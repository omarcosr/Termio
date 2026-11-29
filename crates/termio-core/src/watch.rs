//! Local copies of remote files opened in an editor, watched for saves so the UI can offer to
//! upload them back. The runtime has no file change events: a thread compares each file's size
//! and modification time once a second while any is watched. A save arrives as an
//! `edit.changed` event, once per change.

use crate::events;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime};

/// How often the files are looked at: a save shows up within a second, for one stat per file.
const INTERVAL: Duration = Duration::from_secs(1);

/// What tells one save from another.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Stamp {
    size: u64,
    modified: Option<SystemTime>,
}

fn stamp(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some(Stamp { size: meta.len(), modified: meta.modified().ok() })
}

/// The files watched, by id, each with the stamp it had when last looked at.
#[derive(Default)]
struct Watches {
    next: u64,
    files: HashMap<u64, (PathBuf, Option<Stamp>)>,
    /// A thread is looking at the files; it ends once none is left.
    polling: bool,
}

impl Watches {
    fn add(&mut self, path: PathBuf) -> u64 {
        self.next += 1;
        let seen = stamp(&path);
        self.files.insert(self.next, (path, seen));
        self.next
    }

    fn remove(&mut self, id: u64) {
        self.files.remove(&id);
    }

    /// The watches whose file changed since the last look. A file that is gone is not a change:
    /// editors that save through a temporary file remove it for a moment.
    fn changed(&mut self) -> Vec<(u64, PathBuf)> {
        let mut changed = Vec::new();
        for (id, (path, seen)) in &mut self.files {
            let Some(now) = stamp(path) else { continue };
            if *seen != Some(now) {
                *seen = Some(now);
                changed.push((*id, path.clone()));
            }
        }
        changed.sort_by_key(|(id, _)| *id);
        changed
    }
}

static WATCHES: Mutex<Option<Watches>> = Mutex::new(None);

fn watches() -> MutexGuard<'static, Option<Watches>> {
    WATCHES.lock().unwrap_or_else(|p| p.into_inner())
}

fn poll() {
    loop {
        std::thread::sleep(INTERVAL);
        let changed = {
            let mut guard = watches();
            let state = guard.get_or_insert_with(Watches::default);
            if state.files.is_empty() {
                state.polling = false;
                return;
            }
            state.changed()
        };
        for (id, path) in changed {
            events::emit(json!({ "type": "edit.changed", "watch": id, "path": path.display().to_string() }));
        }
    }
}

/// `edit.watch` starts watching `path` and answers its `watch` id; `edit.unwatch` stops one.
pub fn call(operation: &str, request: &Value) -> Result<Value, String> {
    match operation {
        "edit.watch" => {
            let path = request["path"].as_str().filter(|path| !path.is_empty()).ok_or("missing path")?;
            let mut guard = watches();
            let state = guard.get_or_insert_with(Watches::default);
            let id = state.add(PathBuf::from(path));
            if !state.polling {
                if let Err(error) = std::thread::Builder::new().name("termio-edit-watch".into()).spawn(poll) {
                    state.remove(id);
                    return Err(error.to_string());
                }
                state.polling = true;
            }
            Ok(json!({ "watch": id }))
        }
        "edit.unwatch" => {
            let id = request["watch"].as_u64().ok_or("missing watch")?;
            watches().get_or_insert_with(Watches::default).remove(id);
            Ok(json!({}))
        }
        _ => Err(format!("unknown op '{operation}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{File, OpenOptions};
    use std::io::Write;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("termio-watch-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("notes.txt")
    }

    #[test]
    fn a_save_is_reported_once() {
        let path = scratch("save");
        std::fs::write(&path, "first").unwrap();
        let mut watches = Watches::default();
        let id = watches.add(path.clone());
        assert!(watches.changed().is_empty(), "nothing changed since the download");

        OpenOptions::new().append(true).open(&path).unwrap().write_all(b" and more").unwrap();
        assert_eq!(watches.changed(), vec![(id, path.clone())]);
        assert!(watches.changed().is_empty(), "one save, one report");

        // Same size, new time: still a save.
        let file = File::options().write(true).open(&path).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000)).unwrap();
        drop(file);
        assert_eq!(watches.changed(), vec![(id, path.clone())]);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_file_gone_for_a_moment_is_not_a_save() {
        let path = scratch("gone");
        std::fs::write(&path, "text").unwrap();
        let mut watches = Watches::default();
        let id = watches.add(path.clone());
        let before = stamp(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert!(watches.changed().is_empty());

        // Back with what it had: unchanged; back with new text: a save.
        std::fs::write(&path, "text").unwrap();
        File::options().write(true).open(&path).unwrap().set_modified(before.modified.unwrap()).unwrap();
        assert!(watches.changed().is_empty());
        std::fs::write(&path, "new text").unwrap();
        assert_eq!(watches.changed(), vec![(id, path.clone())]);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_file_no_longer_watched_is_not_reported() {
        let path = scratch("unwatched");
        std::fs::write(&path, "text").unwrap();
        let mut watches = Watches::default();
        let id = watches.add(path.clone());
        watches.remove(id);
        std::fs::write(&path, "changed text").unwrap();
        assert!(watches.changed().is_empty());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
