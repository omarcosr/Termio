// Included into `ssh::tests`: the test server's SFTP subsystem and the tests that use the
// forward, reconnect and SFTP paths.

/// An in-memory file system behind the test server's SFTP subsystem.
#[derive(Default)]
struct MemoryFs {
    files: std::collections::BTreeMap<String, Vec<u8>>,
    dirs: std::collections::BTreeSet<String>,
    /// Permission bits set with SETSTAT; the default otherwise.
    modes: std::collections::BTreeMap<String, u32>,
    /// Modification times set with SETSTAT; the default otherwise.
    times: std::collections::BTreeMap<String, u32>,
    /// Symbolic links: their path, and the absolute path they point to.
    links: std::collections::BTreeMap<String, String>,
    /// Directory handles opened and not closed yet.
    open_dirs: usize,
    /// Listings of a `slow` folder started.
    slow_reads: usize,
    /// A file whose next open fails, once.
    fail_next_open: Option<String>,
}

/// Names the test server refuses to delete or change, as a file owned by someone else.
const LOCKED: &str = "/locked";

impl MemoryFs {
    /// The path a link points to, else the path itself.
    fn follow(&self, path: String) -> String {
        self.links.get(&path).cloned().unwrap_or(path)
    }
}

fn link_attrs(target: &str) -> FileAttributes {
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some(0o120777);
    attrs.size = Some(target.len() as u64);
    attrs.mtime = Some(1_600_000_000);
    attrs
}

struct SftpServer {
    files: Arc<Mutex<MemoryFs>>,
    handles: std::collections::HashMap<SftpHandle, (String, bool)>,
    next: u32,
}

use russh_sftp::protocol::{Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, SftpHandle, Status, StatusCode, Version};

fn ok(id: u32) -> Status {
    Status { id, status_code: StatusCode::Ok, error_message: "ok".into(), language_tag: "en".into() }
}

fn attrs_with(directory: bool, size: u64, mode: Option<u32>, mtime: Option<u32>) -> FileAttributes {
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some(if directory { 0o040000 | mode.unwrap_or(0o755) } else { 0o100000 | mode.unwrap_or(0o644) });
    attrs.size = Some(size);
    attrs.mtime = Some(mtime.unwrap_or(1_700_000_000));
    // Ids on the wire; the names only reach the client in the long name.
    (attrs.uid, attrs.gid, attrs.user, attrs.group) = (Some(1000), Some(50), Some("termio".into()), Some("staff".into()));
    attrs
}

impl russh_sftp::server::Handler for SftpServer {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(&mut self, _: u32, _: std::collections::HashMap<String, String>) -> Result<Version, Self::Error> {
        Ok(Version::new())
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        let path = if path == "." { "/home/termio".to_owned() } else { path };
        Ok(Name { id, files: vec![File::dummy(path)] })
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
        let mut fs = self.files.lock().unwrap();
        let path = fs.follow(path);
        if !fs.dirs.contains(&path) {
            return Err(StatusCode::NoSuchFile);
        }
        // Its owner can open it only with read and execute.
        if fs.modes.get(&path).is_some_and(|mode| mode & 0o500 != 0o500) {
            return Err(StatusCode::PermissionDenied);
        }
        fs.open_dirs += 1;
        drop(fs);
        self.next += 1;
        let handle = SftpHandle::from(format!("d{}", self.next));
        self.handles.insert(handle.clone(), (path, false));
        Ok(Handle { id, handle })
    }

    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        let (path, listed) = self.handles.get_mut(&handle).ok_or(StatusCode::Failure)?;
        if *listed {
            return Err(StatusCode::Eof);
        }
        *listed = true;
        // A folder slow to list, to cancel a listing half-way.
        if path.ends_with("/slow") {
            self.files.lock().unwrap().slow_reads += 1;
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let prefix = format!("{path}/");
        let fs = self.files.lock().unwrap();
        let child = |full: &String| full.strip_prefix(&prefix).filter(|rest| !rest.contains('/')).map(str::to_owned);
        let mode = |full: &String| fs.modes.get(full).copied();
        let time = |full: &String| fs.times.get(full).copied();
        let mut files: Vec<File> = fs.dirs.iter().filter_map(|dir| child(dir).map(|name| File::new(name, attrs_with(true, 0, mode(dir), time(dir))))).collect();
        files.extend(fs.files.iter().filter_map(|(file, data)| child(file).map(|name| File::new(name, attrs_with(false, data.len() as u64, mode(file), time(file))))));
        files.extend(fs.links.iter().filter_map(|(link, target)| child(link).map(|name| File::new(name, link_attrs(target)))));
        // A server that sends no long names: the client only has the ids.
        for file in files.iter_mut().filter(|file| file.filename.starts_with("bare")) {
            file.longname.clear();
        }
        Ok(Name { id, files })
    }

    async fn open(&mut self, id: u32, filename: String, flags: OpenFlags, _: FileAttributes) -> Result<Handle, Self::Error> {
        let mut fs = self.files.lock().unwrap();
        if fs.fail_next_open.as_deref() == Some(filename.as_str()) {
            fs.fail_next_open = None;
            return Err(StatusCode::Failure);
        }
        if flags.contains(OpenFlags::EXCLUDE) &&(fs.files.contains_key(&filename) || fs.dirs.contains(&filename)) {
            return Err(StatusCode::Failure);
        }
        if flags.contains(OpenFlags::CREATE) {
            fs.files.insert(filename.clone(), Vec::new());
        } else if !fs.files.contains_key(&filename) {
            return Err(StatusCode::NoSuchFile);
        }
        self.next += 1;
        let handle = SftpHandle::from(format!("f{}", self.next));
        self.handles.insert(handle.clone(), (filename, false));
        Ok(Handle { id, handle })
    }

    async fn read(&mut self, id: u32, handle: SftpHandle, offset: u64, len: u32) -> Result<Data, Self::Error> {
        let (path, _) = self.handles.get(&handle).ok_or(StatusCode::Failure)?;
        let fs = self.files.lock().unwrap();
        let data = fs.files.get(path).ok_or(StatusCode::NoSuchFile)?;
        let start = offset as usize;
        if start >= data.len() {
            return Err(StatusCode::Eof);
        }
        Ok(Data { id, data: data[start..(start + len as usize).min(data.len())].to_vec() })
    }

    async fn write(&mut self, id: u32, handle: SftpHandle, offset: u64, data: Vec<u8>) -> Result<Status, Self::Error> {
        let (path, _) = self.handles.get(&handle).ok_or(StatusCode::Failure)?;
        let mut fs = self.files.lock().unwrap();
        let file = fs.files.get_mut(path).ok_or(StatusCode::NoSuchFile)?;
        let end = offset as usize + data.len();
        if file.len() < end {
            file.resize(end, 0);
        }
        file[offset as usize..end].copy_from_slice(&data);
        Ok(ok(id))
    }

    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        if self.handles.remove(&handle).is_some() && handle.as_bytes().starts_with(b"d") {
            self.files.lock().unwrap().open_dirs -= 1;
        }
        Ok(ok(id))
    }

    async fn stat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        let fs = self.files.lock().unwrap();
        let path = fs.follow(path);
        let time = fs.times.get(&path).copied();
        let mode = fs.modes.get(&path).copied();
        if fs.dirs.contains(&path) {
            return Ok(Attrs { id, attrs: attrs_with(true, 0, mode, time) });
        }
        fs.files.get(&path).map(|data| Attrs { id, attrs: attrs_with(false, data.len() as u64, mode, time) }).ok_or(StatusCode::NoSuchFile)
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        if let Some(target) = self.files.lock().unwrap().links.get(&path) {
            return Ok(Attrs { id, attrs: link_attrs(target) });
        }
        self.stat(id, path).await
    }

    async fn readlink(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        let target = self.files.lock().unwrap().links.get(&path).cloned().ok_or(StatusCode::NoSuchFile)?;
        Ok(Name { id, files: vec![File::dummy(target)] })
    }

    async fn symlink(&mut self, id: u32, link: String, target: String) -> Result<Status, Self::Error> {
        self.files.lock().unwrap().links.insert(link, target);
        Ok(ok(id))
    }

    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Result<Attrs, Self::Error> {
        let path = self.handles.get(&handle).ok_or(StatusCode::Failure)?.0.clone();
        self.stat(id, path).await
    }

    async fn mkdir(&mut self, id: u32, path: String, _: FileAttributes) -> Result<Status, Self::Error> {
        self.files.lock().unwrap().dirs.insert(path);
        Ok(ok(id))
    }

    async fn remove(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
        let mut fs = self.files.lock().unwrap();
        if path.ends_with(LOCKED) {
            return Err(StatusCode::PermissionDenied);
        }
        if fs.links.remove(&path).is_some() {
            return Ok(ok(id));
        }
        fs.files.remove(&path).map(|_| ok(id)).ok_or(StatusCode::NoSuchFile)
    }

    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
        let mut fs = self.files.lock().unwrap();
        let prefix = format!("{path}/");
        if fs.files.keys().chain(fs.dirs.iter()).any(|inner| inner.starts_with(&prefix)) {
            return Err(StatusCode::Failure);
        }
        if fs.dirs.remove(&path) { Ok(ok(id)) } else { Err(StatusCode::NoSuchFile) }
    }

    async fn setstat(&mut self, id: u32, path: String, attrs: FileAttributes) -> Result<Status, Self::Error> {
        let mut fs = self.files.lock().unwrap();
        let path = fs.follow(path);
        if !fs.files.contains_key(&path) && !fs.dirs.contains(&path) {
            return Err(StatusCode::NoSuchFile);
        }
        if path.ends_with(LOCKED) && attrs.permissions.is_some() {
            return Err(StatusCode::PermissionDenied);
        }
        if let Some(mode) = attrs.permissions {
            fs.modes.insert(path.clone(), mode & 0o7777);
        }
        if let Some(mtime) = attrs.mtime {
            fs.times.insert(path, mtime);
        }
        Ok(ok(id))
    }

    async fn rename(&mut self, id: u32, from: String, to: String) -> Result<Status, Self::Error> {
        let mut fs = self.files.lock().unwrap();
        let data = fs.files.remove(&from).ok_or(StatusCode::NoSuchFile)?;
        fs.files.insert(to, data);
        Ok(ok(id))
    }
}

#[test]
fn sftp_lists_uploads_downloads_and_renames() {
    let (port, _, _) = runtime().block_on(serve());
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    let dir = std::env::temp_dir().join(format!("termio-sftp-{port}"));
    std::fs::create_dir_all(&dir).unwrap();
    let local = dir.join("up.bin");
    let payload: Vec<u8> = (0..700_000u32).map(|n| (n * 7) as u8).collect();
    std::fs::write(&local, &payload).unwrap();
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.unwrap();
        assert_eq!(sftp.home().await.unwrap(), "/home/termio");
        sftp.mkdir("/home/termio").await.unwrap();
        sftp.mkdir("/home/termio/logs").await.unwrap();
        let progress = std::sync::atomic::AtomicU64::new(0);
        let sent = sftp.upload(&local, "/home/termio/data.bin", |done| progress.store(done, Ordering::SeqCst)).await.unwrap();
        assert_eq!(sent, payload.len() as u64);
        assert_eq!(progress.load(Ordering::SeqCst), sent);
        let listing = sftp.list("/home/termio").await.unwrap();
        let shape: Vec<(&str, bool)> = listing.iter().map(|entry| (entry.name.as_str(), entry.directory)).collect();
        assert_eq!(shape, [("logs", true), ("data.bin", false)], "directories first");
        assert_eq!(listing[1].size, payload.len() as u64);
        assert_eq!((listing[0].mode, listing[1].mode), (0o755, 0o644), "the permission bits, without the file type");
        sftp.chmod("/home/termio/data.bin", 0o600).await.unwrap();
        sftp.chmod("/home/termio/logs", 0o750).await.unwrap();
        let modes: Vec<u32> = sftp.list("/home/termio").await.unwrap().iter().map(|entry| entry.mode).collect();
        assert_eq!(modes, [0o750, 0o600]);
        assert!(sftp.chmod("/home/termio/missing", 0o600).await.is_err());
        // A copy that stopped short resumes: only the rest is sent, after what is there.
        let half = &payload[..300_000];
        std::fs::write(dir.join("half.bin"), half).unwrap();
        sftp.upload(&dir.join("half.bin"), "/home/termio/partial.bin", |_| {}).await.unwrap();
        let first = std::sync::atomic::AtomicU64::new(u64::MAX);
        let resumed = sftp.upload_from(&local, "/home/termio/partial.bin", half.len() as u64, |done| { first.fetch_min(done, Ordering::SeqCst); }).await.unwrap();
        assert_eq!(resumed, payload.len() as u64);
        assert!(first.load(Ordering::SeqCst) > half.len() as u64, "progress counts from where it resumed");
        sftp.download("/home/termio/partial.bin", &dir.join("partial.bin"), |_| {}).await.unwrap();
        assert_eq!(std::fs::read(dir.join("partial.bin")).unwrap(), payload);
        sftp.remove("/home/termio/partial.bin", false).await.unwrap();
        sftp.rename("/home/termio/data.bin", "/home/termio/renamed.bin").await.unwrap();
        let back = dir.join("down.bin");
        sftp.download("/home/termio/renamed.bin", &back, |_| {}).await.unwrap();
        assert_eq!(std::fs::read(&back).unwrap(), payload);
        sftp.remove("/home/termio/renamed.bin", false).await.unwrap();
        assert!(sftp.list("/home/termio").await.unwrap().iter().all(|entry| entry.name != "renamed.bin"));
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sftp_resumes_downloads_and_keeps_modification_times() {
    let (port, _, _) = runtime().block_on(serve());
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    let dir = std::env::temp_dir().join(format!("termio-sftp-times-{port}"));
    std::fs::create_dir_all(&dir).unwrap();
    let local = dir.join("source.bin");
    let payload: Vec<u8> = (0..600_000u32).map(|n| (n * 13) as u8).collect();
    std::fs::write(&local, &payload).unwrap();
    let stamp = std::time::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    std::fs::File::options().write(true).open(&local).unwrap().set_modified(stamp).unwrap();
    let modified = |path: &std::path::Path| std::fs::metadata(path).unwrap().modified().unwrap();
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.unwrap();
        sftp.mkdir("/home/termio").await.unwrap();
        sftp.upload(&local, "/home/termio/source.bin", |_| {}).await.unwrap();
        let listing = sftp.list("/home/termio").await.unwrap();
        assert_eq!(listing[0].modified, 1_600_000_000, "the upload keeps the local modification time");

        let whole = dir.join("whole.bin");
        sftp.download("/home/termio/source.bin", &whole, |_| {}).await.unwrap();
        assert_eq!(std::fs::read(&whole).unwrap(), payload);
        assert_eq!(modified(&whole), stamp, "the download keeps the remote modification time");

        // A download that stopped short: the bytes it has stay, the rest comes from where it stopped.
        let partial = dir.join("partial.bin");
        let mut start = payload[..250_000].to_vec();
        start.extend_from_slice(b"bytes written after the cut");
        std::fs::write(&partial, &start).unwrap();
        let first = std::sync::atomic::AtomicU64::new(u64::MAX);
        let total = sftp.download_from("/home/termio/source.bin", &partial, 250_000, |done| { first.fetch_min(done, Ordering::SeqCst); }).await.unwrap();
        assert_eq!(total, payload.len() as u64);
        assert!(first.load(Ordering::SeqCst) > 250_000, "progress counts from where it resumed");
        assert_eq!(std::fs::read(&partial).unwrap(), payload);
        assert_eq!(modified(&partial), stamp);

        // An offset past the local file would leave a gap of zeros: it starts over instead.
        let short = dir.join("short.bin");
        std::fs::write(&short, &payload[..1000]).unwrap();
        assert_eq!(sftp.download_from("/home/termio/source.bin", &short, 5000, |_| {}).await.unwrap(), payload.len() as u64);
        assert_eq!(std::fs::read(&short).unwrap(), payload);
        // So does one past the remote file: a longer local file of something else is not kept.
        let stale = dir.join("stale.bin");
        std::fs::write(&stale, vec![7u8; payload.len() + 50_000]).unwrap();
        assert_eq!(sftp.download_from("/home/termio/source.bin", &stale, payload.len() as u64 + 10, |_| {}).await.unwrap(), payload.len() as u64);
        assert_eq!(std::fs::read(&stale).unwrap(), payload);
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn sftp_makes_empty_files_and_deletes_folders_with_their_contents() {
    let (port, _, _) = runtime().block_on(serve());
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.unwrap();
        sftp.mkdir("/home/termio").await.unwrap();
        sftp.mkdir("/home/termio/site").await.unwrap();
        sftp.mkdir("/home/termio/site/css").await.unwrap();
        sftp.create_new("/home/termio/site/index.html").await.unwrap();
        sftp.create_new("/home/termio/site/css/main.css").await.unwrap();
        assert!(sftp.create_new("/home/termio/site/index.html").await.is_err(), "an existing file is not replaced");
        let listing = sftp.list("/home/termio/site").await.unwrap();
        assert_eq!(listing.iter().map(|entry| (entry.name.as_str(), entry.size)).collect::<Vec<_>>(), [("css", 0), ("index.html", 0)]);
        assert!(sftp.remove("/home/termio/site", true).await.is_err(), "a plain rmdir refuses a folder with files");
        sftp.remove_all("/home/termio/site").await.unwrap();
        assert!(sftp.list("/home/termio").await.unwrap().is_empty());
    });
}

#[test]
fn sftp_lists_links_with_their_targets_and_owners() {
    let (port, _, _) = runtime().block_on(serve());
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.unwrap();
        for dir in ["/home/termio", "/srv", "/srv/www"] {
            sftp.mkdir(dir).await.unwrap();
        }
        for file in ["/srv/www/index.html", "/home/termio/notes.txt", "/home/termio/bare.txt"] {
            sftp.create_new(file).await.unwrap();
        }
        sftp.session.write("/home/termio/notes.txt", b"hello").await.unwrap();
        sftp.chmod("/home/termio/notes.txt", 0o600).await.unwrap();
        sftp.session.symlink("/home/termio/www", "/srv/www").await.unwrap();
        sftp.session.symlink("/home/termio/latest", "/home/termio/notes.txt").await.unwrap();
        sftp.session.symlink("/home/termio/gone", "/home/termio/missing").await.unwrap();
        let listing = sftp.list("/home/termio").await.unwrap();
        let shape: Vec<(&str, bool, Option<&str>)> = listing.iter().map(|entry| (entry.name.as_str(), entry.directory, entry.link.as_deref())).collect();
        assert_eq!(shape, [
            ("www", true, Some("/srv/www")),
            ("bare.txt", false, None),
            ("gone", false, Some("/home/termio/missing")),
            ("latest", false, Some("/home/termio/notes.txt")),
            ("notes.txt", false, None),
        ], "a link to a folder sorts with the folders; a broken one stays a file");
        assert_eq!(listing[3].size, 5, "a link to a file has the file's size");
        assert_eq!((listing[0].mode, listing[3].mode), (0o755, 0o600), "and the mode a chmod of it changes, not the link's own");
        let owners =|name: &str| listing.iter().find(|entry| entry.name == name).map(|entry| (entry.owner.as_str(), entry.group.as_str())).unwrap();
        assert_eq!(owners("notes.txt"), ("termio", "staff"), "names from the long name");
        assert_eq!(owners("bare.txt"), ("1000", "50"), "the ids without one");
        let inside: Vec<String> = sftp.list("/home/termio/www").await.unwrap().into_iter().map(|entry| entry.name).collect();
        assert_eq!(inside, ["index.html"], "a link to a folder opens as that folder");
        assert_eq!(sftp.remove_all("/home/termio/www").await.unwrap(), WalkOutcome { done: 1, failed: Vec::new() });
        assert!(sftp.list("/home/termio").await.unwrap().iter().all(|entry| entry.name != "www"), "the link is gone");
        assert_eq!(sftp.list("/srv/www").await.unwrap().len(), 1, "what it pointed to is not deleted");
    });
}

#[test]
fn with_one_sftp_channel_listings_still_work_with_numeric_owners() {
    let (port, _) = runtime().block_on(serve_files(Some(1)));
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.expect("one channel is enough");
        sftp.mkdir("/home/termio").await.unwrap();
        sftp.create_new("/home/termio/notes.txt").await.unwrap();
        sftp.session.symlink("/home/termio/latest", "/home/termio/notes.txt").await.unwrap();
        let listing = sftp.list("/home/termio").await.unwrap();
        let shape: Vec<(&str, Option<&str>)> = listing.iter().map(|entry| (entry.name.as_str(), entry.link.as_deref())).collect();
        assert_eq!(shape, [("latest", Some("/home/termio/notes.txt")), ("notes.txt", None)]);
        assert_eq!((listing[1].owner.as_str(), listing[1].group.as_str()), ("1000", "50"), "no long names on the one channel");
    });
}

#[test]
fn a_listing_dropped_half_way_closes_its_directory() {
    let (port, files) = runtime().block_on(serve_files(None));
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    let sftp = Arc::new(runtime().block_on(Sftp::connect(&target(port, "secret"), verifier)).unwrap());
    runtime().block_on(async {
        sftp.mkdir("/home/termio").await.unwrap();
        sftp.mkdir("/home/termio/slow").await.unwrap();
    });
    let listing = {
        let sftp = sftp.clone();
        runtime().spawn(async move { sftp.list("/home/termio/slow").await })
    };
    // Reading means the client has the handle: the cancel comes after it is known.
    wait_for("the listing to start reading", || files.lock().unwrap().slow_reads == 1);
    listing.abort();
    wait_for("the directory to be closed", || files.lock().unwrap().open_dirs == 0);
}

#[test]
fn remove_all_deletes_links_inside_not_what_they_point_to_and_goes_past_failures() {
    let (port, _) = runtime().block_on(serve_files(None));
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.unwrap();
        for dir in ["/home/termio", "/home/termio/site", "/home/termio/site/sub", "/srv", "/srv/www"] {
            sftp.mkdir(dir).await.unwrap();
        }
        for file in ["/srv/www/index.html", "/home/termio/site/a.txt", "/home/termio/site/sub/b.txt", "/home/termio/site/sub/locked"] {
            sftp.create_new(file).await.unwrap();
        }
        sftp.session.symlink("/home/termio/site/shared", "/srv/www").await.unwrap();
        let outcome = sftp.remove_all("/home/termio/site").await.unwrap();
        assert_eq!(outcome.failed.iter().map(|(path, _)| path.as_str()).collect::<Vec<_>>(), ["/home/termio/site/sub/locked"]);
        assert_eq!(outcome.done, 3, "a.txt, the link and b.txt");
        let names = async |dir: &str| sftp.list(dir).await.unwrap().into_iter().map(|entry| entry.name).collect::<Vec<_>>();
        assert_eq!(names("/home/termio/site").await, ["sub"], "the folders holding what stayed stay");
        assert_eq!(names("/home/termio/site/sub").await, ["locked"]);
        assert_eq!(names("/srv/www").await, ["index.html"], "a link's folder keeps what it holds");
        assert!(outcome.into_result().unwrap_err().contains("/home/termio/site/sub/locked"));
    });
}

#[test]
fn recursive_chmod_changes_only_the_files_or_folders_asked_and_never_follows_links() {
    let (port, files) = runtime().block_on(serve_files(None));
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.unwrap();
        for dir in ["/home/termio", "/home/termio/site", "/home/termio/site/css", "/srv"] {
            sftp.mkdir(dir).await.unwrap();
        }
        for file in ["/home/termio/site/index.html", "/home/termio/site/css/main.css", "/home/termio/site/locked", "/srv/secret.txt"] {
            sftp.create_new(file).await.unwrap();
        }
        sftp.session.symlink("/home/termio/site/data", "/srv").await.unwrap();
        let mode = |path: &str| files.lock().unwrap().modes.get(path).copied();
        let failed = |outcome: &WalkOutcome| outcome.failed.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>();
        let locked = vec!["/home/termio/site/locked".to_owned()];

        let outcome = sftp.chmod_recursive("/home/termio/site", 0o750, ChmodScope::Folders).await.unwrap();
        assert_eq!((outcome.done, failed(&outcome)), (2, vec![]));
        assert_eq!((mode("/home/termio/site"), mode("/home/termio/site/css"), mode("/home/termio/site/css/main.css")), (Some(0o750), Some(0o750), None));

        let outcome = sftp.chmod_recursive("/home/termio/site", 0o600, ChmodScope::Files).await.unwrap();
        assert_eq!((outcome.done, failed(&outcome)), (2, locked.clone()), "one failure does not stop the rest");
        assert_eq!((mode("/home/termio/site"), mode("/home/termio/site/css/main.css"), mode("/home/termio/site/index.html")), (Some(0o750), Some(0o600), Some(0o600)));
        assert_eq!((mode("/srv"), mode("/srv/secret.txt")), (None, None), "a link inside is not followed");

        // Picked items follow the scope too; a link picked is not followed.
        assert_eq!(sftp.chmod_recursive("/home/termio/site/index.html", 0o640, ChmodScope::Folders).await.unwrap(), WalkOutcome::default());
        assert_eq!(sftp.chmod_recursive("/home/termio/site/index.html", 0o640, ChmodScope::Files).await.unwrap().done, 1);
        assert_eq!(mode("/home/termio/site/index.html"), Some(0o640));
        assert_eq!(sftp.chmod_recursive("/home/termio/site/data", 0o700, ChmodScope::All).await.unwrap(), WalkOutcome::default());
        assert_eq!(mode("/srv"), None);

        // A folder that cannot be opened now is changed first, then opened.
        sftp.chmod("/home/termio/site/css", 0o000).await.unwrap();
        let outcome = sftp.chmod_recursive("/home/termio/site", 0o755, ChmodScope::All).await.unwrap();
        assert_eq!((outcome.done, failed(&outcome)), (4, locked.clone()));
        assert_eq!(mode("/home/termio/site/css/main.css"), Some(0o755));
        // A mode that shuts folders changes them after what they hold.
        let outcome = sftp.chmod_recursive("/home/termio/site", 0o644, ChmodScope::All).await.unwrap();
        assert_eq!((outcome.done, failed(&outcome)), (4, locked));
        assert_eq!((mode("/home/termio/site"), mode("/home/termio/site/css"), mode("/home/termio/site/css/main.css")), (Some(0o644), Some(0o644), Some(0o644)));
        assert!(sftp.chmod_recursive("/home/termio/missing", 0o700, ChmodScope::All).await.is_err());
    });
}

#[test]
fn search_finds_names_under_a_folder_with_size_and_date_conditions() {
    let (port, _, _) = runtime().block_on(serve());
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    runtime().block_on(async {
        let sftp = Sftp::connect(&target(port, "secret"), verifier).await.unwrap();
        for dir in ["/home/termio", "/home/termio/logs", "/home/termio/logs/2024"] {
            sftp.mkdir(dir).await.unwrap();
        }
        for (file, size) in [("/home/termio/logs/app.log", 100), ("/home/termio/logs/old.log", 10), ("/home/termio/logs/notes.txt", 1), ("/home/termio/logs/2024/jan.log", 500)] {
            sftp.create_new(file).await.unwrap();
            sftp.session.write(file, &vec![b'x'; size]).await.unwrap();
        }
        let mut attrs = russh_sftp::protocol::FileAttributes::empty();
        attrs.mtime = Some(1_600_000_000);
        sftp.session.set_metadata("/home/termio/logs/2024/jan.log", attrs).await.unwrap();
        // A link back up the tree: followed, the walk would never end.
        sftp.session.symlink("/home/termio/logs/up", "/home/termio").await.unwrap();
        let search = async |query: SearchQuery| {
            let mut found = Vec::new();
            let count = sftp.search("/home/termio", &query, |dir, entries| found.push((dir.to_owned(), entries.into_iter().map(|entry| entry.name).collect::<Vec<_>>()))).await.unwrap();
            assert_eq!(count as usize, found.iter().map(|(_, names)| names.len()).sum::<usize>());
            found.retain(|(_, names)| !names.is_empty());
            found
        };
        let mut walked = Vec::new();
        sftp.search("/home/termio", &SearchQuery { pattern: "nothing like it".into(), ..Default::default() }, |dir, entries| walked.push((dir.to_owned(), entries.len()))).await.unwrap();
        assert_eq!(walked, [("/home/termio".to_owned(), 0), ("/home/termio/logs".to_owned(), 0), ("/home/termio/logs/2024".to_owned(), 0)], "every folder walked is reported, matches or not");
        let pattern = |pattern: &str| SearchQuery { pattern: pattern.into(), ..Default::default() };
        let owned = |found: &[(&str, &[&str])]| found.iter().map(|(dir, names)| (dir.to_string(), names.iter().map(|name| name.to_string()).collect::<Vec<_>>())).collect::<Vec<_>>();

        assert_eq!(search(pattern("*.log")).await, owned(&[("/home/termio/logs", &["app.log", "old.log"]), ("/home/termio/logs/2024", &["jan.log"])]));
        assert_eq!(search(pattern("APP")).await, owned(&[("/home/termio/logs", &["app.log"])]), "no wildcard: any name containing it, any case");
        assert_eq!(search(pattern("20?4")).await, owned(&[("/home/termio/logs", &["2024"])]), "folders match by name");
        assert_eq!(search(SearchQuery { min_size: Some(50), ..pattern("") }).await, owned(&[("/home/termio/logs", &["app.log"]), ("/home/termio/logs/2024", &["jan.log"])]), "a size leaves folders out");
        assert_eq!(search(SearchQuery { max_size: Some(50), ..pattern("*.log") }).await, owned(&[("/home/termio/logs", &["old.log"])]));
        assert_eq!(search(SearchQuery { before: Some(1_650_000_000), ..pattern("*.log") }).await, owned(&[("/home/termio/logs/2024", &["jan.log"])]));
        assert_eq!(search(SearchQuery { after: Some(1_650_000_000), ..pattern("*.log") }).await, owned(&[("/home/termio/logs", &["app.log", "old.log"])]));
        assert_eq!(search(SearchQuery { limit: Some(2), ..pattern("*.log") }).await, owned(&[("/home/termio/logs", &["app.log", "old.log"])]), "it stops at the limit");
        let mut links = Vec::new();
        sftp.search("/home/termio", &pattern("up"), |_, entries| links.extend(entries)).await.unwrap();
        assert_eq!(links.iter().map(|entry| (entry.link.as_deref(), entry.directory)).collect::<Vec<_>>(), [(Some("/home/termio"), true)], "a link found is told where it points");
        assert!(sftp.search("/home/termio/missing", &pattern("x"), |_, _| {}).await.is_err());
    });
}

#[test]
fn wildcards_match_whole_names_in_time_bounded_by_their_lengths() {
    let matches = |pattern: &str, name: &str| SearchQuery { pattern: pattern.into(), ..Default::default() }.matches(&RemoteEntry { name: name.into(), directory: false, size: 0, modified: 0, mode: 0, link: None, owner: String::new(), group: String::new() });
    assert!(matches("*.log", "App.LOG"));
    assert!(!matches("*.log", "app.log.gz"));
    assert!(matches("a?c*", "abcdef"));
    assert!(matches("*a*b", "xaxxb"));
    assert!(!matches("*a*b", "xaxxbx"));
    assert!(!matches("?", ""));
    // Every star retried at every place took exponential time here.
    let (pattern, name): (Vec<char>, Vec<char>) = (format!("{}b", "*a".repeat(20)).chars().collect(), "a".repeat(60).chars().collect());
    let (sender, answer) = std::sync::mpsc::channel();
    std::thread::spawn(move || sender.send(wildcard(&pattern, &name)));
    assert_eq!(answer.recv_timeout(Duration::from_secs(2)), Ok(false));
}

#[test]
fn owners_come_from_ls_style_long_names_only() {
    assert_eq!(long_name_owners("drwxr-xr-x    2 www-data www-data     4096 Jan  1 12:00 site", Some(4096)), Some(("www-data".into(), "www-data".into())));
    assert_eq!(long_name_owners("-rw-r--r--+   1 ana      staff          12 Mar  3  2023 a b.txt", Some(12)), Some(("ana".into(), "staff".into())));
    assert_eq!(long_name_owners("-rw-r--r--   1 john doe staff     12 Mar  3  2023 a.txt", Some(12)), None, "an owner with a space");
    assert_eq!(long_name_owners("-rw-r--r--   1 john doe 1000      12 Mar  3  2023 a.txt", Some(12)), None, "a number in the size column that is not the size");
    assert_eq!(long_name_owners("crw-rw-rw-   1 root root 1, 3 Jan  1 12:00 null", Some(0)), None);
    assert_eq!(long_name_owners("site", None), None);
    assert_eq!(long_name_owners("12/01/2023  10:00 AM    <DIR>  site and more words", None), None);
}

#[test]
fn a_local_forward_carries_tcp_to_the_remote_side() {
    // The "remote" service: echoes what it reads, upper-cased.
    let service = runtime().block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let service_port = service.local_addr().unwrap().port();
    runtime().spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        while let Ok((mut socket, _)) = service.accept().await {
            let mut buffer = [0u8; 64];
            let read = socket.read(&mut buffer).await.unwrap_or(0);
            let _ = socket.write_all(&buffer[..read].to_ascii_uppercase()).await;
        }
    });
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let local_port = free.local_addr().unwrap().port();
    drop(free);

    let (port, _, _) = runtime().block_on(serve());
    let sink = Arc::new(Collect::default());
    let mut via = target(port, "secret");
    via.forwards.push(Forward { local_port, remote_host: "127.0.0.1".into(), remote_port: service_port });
    let _shell = SshShell::connect(via, 80, 24, Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) }), sink.clone());
    wait_for("the forward", || sink.notices.lock().unwrap().iter().any(|(kind, _)| kind == "forward.up"));
    let reply = runtime().block_on(async {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", local_port)).await.unwrap();
        socket.write_all(b"through the tunnel").await.unwrap();
        let mut buffer = [0u8; 64];
        let read = socket.read(&mut buffer).await.unwrap();
        String::from_utf8_lossy(&buffer[..read]).into_owned()
    });
    assert_eq!(reply, "THROUGH THE TUNNEL");
}

#[test]
fn a_dropped_link_reconnects_by_itself() {
    let (port, _, _) = runtime().block_on(serve());
    let sink = Arc::new(Collect::default());
    let shell = SshShell::connect(target(port, "secret"), 80, 24, Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) }), sink.clone());
    wait_for("the welcome", || String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("welcome"));
    shell.write(b"drop\r").unwrap();
    wait_for("the second welcome", || String::from_utf8_lossy(&sink.output.lock().unwrap()).matches("welcome").count() == 2);
    assert_eq!(*sink.statuses.lock().unwrap(), ["connecting", "authenticating", "connected", "reconnecting", "authenticating", "connected"]);
    assert!(sink.closed.lock().unwrap().is_none(), "the tab never saw the drop as an end");
    assert!(String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("Reconnecting"));
    shell.write(b"ls").unwrap();
    wait_for("the echo after reconnecting", || String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("echo:ls"));
    assert!(sink.notices.lock().unwrap().iter().any(|(kind, _)| kind == "latency"), "typing reports the echo latency");
}

/// Drop after drop, each reconnect comes after the first, short delay: the backoff starts over
/// once a connection is back up.
#[test]
fn repeated_drops_each_reconnect_quickly() {
    let (port, _, _) = runtime().block_on(serve());
    let sink = Arc::new(Collect::default());
    let shell = SshShell::connect(target(port, "secret"), 80, 24, Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) }), sink.clone());
    for round in 1..=4usize {
        wait_for("the welcome", || String::from_utf8_lossy(&sink.output.lock().unwrap()).matches("welcome").count() == round);
        let started = std::time::Instant::now();
        shell.write(b"drop\r").unwrap();
        for _ in 0..1000 {
            if String::from_utf8_lossy(&sink.output.lock().unwrap()).matches("welcome").count() == round + 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(String::from_utf8_lossy(&sink.output.lock().unwrap()).matches("welcome").count(), round + 1, "round {round} never came back");
        assert!(started.elapsed() < Duration::from_millis(2500), "round {round} took {:?}", started.elapsed());
    }
    let notices = sink.notices.lock().unwrap();
    assert!(notices.iter().filter(|(kind, _)| kind == "reconnect").all(|(_, detail)| detail.ends_with("retrying in 1 s")), "{notices:?}");
}

#[test]
fn the_agent_starts_over_ssh_and_carries_the_session_over_quic() {
    use crate::agent::AgentShell;
    let (port, _, _) = runtime().block_on(serve_with(true));
    let sink = Arc::new(Collect::default());
    let shell = AgentShell::connect(target(port, "secret"), 100, 30, Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) }), sink.clone());
    wait_for("the agent", || sink.notices.lock().unwrap().iter().any(|(kind, detail)| kind == "transport" && detail == "agent"));
    shell.write(b"echo through-the-agent\r").unwrap();
    for _ in 0..1000 {
        if String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("through-the-agent") && sink.notices.lock().unwrap().iter().any(|(kind, _)| kind == "latency") {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let output = String::from_utf8_lossy(&sink.output.lock().unwrap()).into_owned();
    assert!(output.contains("through-the-agent"), "frames reach the sink as escape sequences: {output:?}");
    assert!(output.contains("\x1b[?25l"), "it is screen state, not the raw byte stream");
    assert!(sink.statuses.lock().unwrap().iter().any(|status| status == "connected"));
    shell.close();
    wait_for("the end", || sink.closed.lock().unwrap().is_some());
}

/// The tab closes while the agent is still starting: the agent that did start on the server is
/// told to end its shell, instead of keeping it for a 15-minute resume nobody will ask for.
#[test]
fn closing_while_the_agent_starts_still_ends_the_remote_shell() {
    use crate::agent::AgentShell;
    let (port, _, _, agents) = runtime().block_on(serve_agents(true));
    let sink = Arc::new(Collect::default());
    let shell = AgentShell::connect(target(port, "secret"), 80, 24, Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) }), sink.clone());
    shell.close();
    wait_for("the agent to start anyway", || agents.lock().unwrap().len() == 1);
    let done = agents.lock().unwrap().pop().unwrap();
    runtime().block_on(async { tokio::time::timeout(Duration::from_secs(10), done).await }).expect("the agent ends its shell").unwrap();
    wait_for("the session to report its end", || sink.closed.lock().unwrap().is_some());
    assert_eq!(*sink.closed.lock().unwrap(), Some(None));
    assert!(sink.output.lock().unwrap().is_empty(), "nothing is shown for a closed tab");
}

#[test]
fn without_the_agent_the_session_falls_back_to_plain_ssh() {
    use crate::agent::AgentShell;
    let (port, _, _) = runtime().block_on(serve());
    let sink = Arc::new(Collect::default());
    let shell = AgentShell::connect(target(port, "secret"), 80, 24, Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) }), sink.clone());
    shell.write(b"typed early").unwrap();
    wait_for("the plain shell", || String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("welcome"));
    assert!(sink.notices.lock().unwrap().iter().any(|(kind, detail)| kind == "agent.missing" && detail.contains("not installed")), "an install would fix it");
    wait_for("the input typed while starting", || String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("echo:typed early"));
}

fn put(fs: &mut MemoryFs, path: &str, contents: &str) {
    fs.files.insert(path.into(), contents.as_bytes().to_vec());
}

/// The stats notices so far, parsed.
fn stats(sink: &Collect) -> Vec<serde_json::Value> {
    sink.notices.lock().unwrap().iter().filter(|(kind, _)| kind == "stats").map(|(_, detail)| serde_json::from_str(detail).unwrap()).collect()
}

fn net_dev(rx: u64, tx: u64) -> String {
    format!("Inter-|   Receive |  Transmit\n face |bytes packets errs drop fifo frame compressed multicast|bytes packets\n    lo: 9{rx} 1 0 0 0 0 0 0 9{tx} 1 0 0 0 0 0 0\n  eth0: {rx} 1 0 0 0 0 0 0 {tx} 1 0 0 0 0 0 0\n")
}

fn diskstats(read: u64, written: u64) -> String {
    format!("   8       0 sda 1 0 {read} 0 1 0 {written} 0 0 0 0\n   7       0 loop0 1 0 9{read} 0 1 0 9{written} 0 0 0 0\n")
}

/// A Linux server's /proc and /sys, as the monitor reads them.
fn linux_files(files: &Mutex<MemoryFs>) {
    {
        let mut fs = files.lock().unwrap();
        for dir in ["/sys/block","/sys/block/sda", "/sys/block/loop0", "/sys/devices/virtual/block", "/sys/devices/virtual/block/loop0", "/sys/devices/virtual/net", "/sys/devices/virtual/net/lo", "/sys/class/hwmon", "/sys/class/hwmon/hwmon0"] {
            fs.dirs.insert(dir.into());
        }
        put(&mut fs, "/proc/stat", "cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 100 0 100 800 0 0 0 0 0 0\n");
        put(&mut fs, "/proc/meminfo", "MemTotal:       1000 kB\nMemAvailable:    400 kB\n");
        put(&mut fs, "/proc/loadavg", "0.10 0.20 0.30 1/80 999\n");
        put(&mut fs, "/proc/uptime", "100.00 50.00\n");
        put(&mut fs, "/proc/net/dev", &net_dev(1000, 2000));
        put(&mut fs, "/proc/diskstats", &diskstats(100, 200));
        put(&mut fs, "/proc/mounts", "proc /proc proc rw 0 0\n");
        put(&mut fs, "/proc/sys/kernel/hostname", "box\n");
        put(&mut fs, "/proc/sys/kernel/osrelease", "6.8.0\n");
        put(&mut fs, "/etc/os-release", "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04 LTS\"\n");
        put(&mut fs, "/sys/class/hwmon/hwmon0/name", "coretemp\n");
        put(&mut fs, "/sys/class/hwmon/hwmon0/temp1_input", "41000\n");
        put(&mut fs, "/sys/class/hwmon/hwmon0/temp1_label", "Core 0\n");
    }
}

/// A session monitored every second.
fn monitored(port: u16) -> (SshShell, Arc<Collect>) {
    let sink = Arc::new(Collect::default());
    let mut monitored = target(port, "secret");
    monitored.monitor = Monitor::new(true, 1.0);
    (SshShell::connect(monitored, 80, 24, Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) }), sink.clone()), sink)
}

fn unavailable(sink: &Collect) -> Vec<String> {
    sink.notices.lock().unwrap().iter().filter(|(kind, _)| kind == "stats.unavailable").map(|(_, reason)| reason.clone()).collect()
}

#[test]
fn server_stats_come_over_sftp_with_rates_between_samples() {
    let (port, files) = runtime().block_on(serve_files(None));
    linux_files(&files);
    let (_shell, sink) = monitored(port);
    wait_for("the first sample", || !stats(&sink).is_empty());
    // The collector waits its interval after a sample before reading again.
    {
        let mut fs = files.lock().unwrap();
        put(&mut fs, "/proc/stat", "cpu  150 0 150 900 0 0 0 0 0 0\ncpu0 150 0 150 900 0 0 0 0 0 0\n");
        put(&mut fs, "/proc/loadavg", "0.10 0.20 0.30 2/81 1000\n");
        put(&mut fs, "/proc/uptime", "102.00 51.00\n");
        put(&mut fs, "/proc/net/dev", &net_dev(5000, 3000));
        put(&mut fs, "/proc/diskstats", &diskstats(500, 600));
    }
    wait_for("the second sample", || stats(&sink).len() >= 2);
    let samples = stats(&sink);
    assert_eq!(samples[0], serde_json::json!({
        "source": "sftp",
        "os": "Ubuntu 24.04 LTS",
        "hostname": "box",
        "kernel": "6.8.0",
        "uptime": 100,
        "load": [0.1, 0.2, 0.3],
        "cpu": { "cores": 1 },
        "memory": { "total": 1_024_000, "used": 614_400, "available": 409_600 },
        "processes": { "total": 80, "running": 1 },
        "temperatures": [{ "name": "coretemp Core 0", "celsius": 41.0 }],
    }), "the first sample has nothing to measure rates against");
    let second = &samples[1];
    assert_eq!(second["cpu"], serde_json::json!({ "cores": 1, "usage": 50.0, "user": 25.0, "system": 25.0, "iowait": 0.0, "steal": 0.0, "perCore": [50.0] }));
    assert_eq!(second["network"], serde_json::json!({ "rx": 2000, "tx": 500, "interfaces": [{ "name": "eth0", "rx": 2000, "tx": 500 }] }), "over the server's 2 s of uptime, loopback left out");
    assert_eq!(second["diskIo"], serde_json::json!({ "read": 102_400, "write": 102_400 }), "the physical disk only");
    assert_eq!(second["processes"], serde_json::json!({ "total": 81, "running": 2 }));
    assert!(!String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("echo:"), "nothing was typed into the shell");
}

#[test]
fn a_monitor_whose_reads_fail_starts_again_on_a_new_channel() {
    let (port, echo) = runtime().block_on(serve_echo(None));
    linux_files(&echo.files);
    let (_shell, sink) = monitored(port);
    wait_for("the first sample", || !stats(&sink).is_empty());
    echo.files.lock().unwrap().fail_next_open = Some("/proc/stat".into());
    wait_for("a sample after the failed read", || stats(&sink).len() >= 2);
    assert!(unavailable(&sink).is_empty(), "the restart worked");
    wait_for("the failed channel to close", || echo.open.lock().unwrap().len() == 2);
}

#[test]
fn a_monitor_that_cannot_restart_says_so_once_and_keeps_trying() {
    let (port, echo) = runtime().block_on(serve_echo(None));
    linux_files(&echo.files);
    let (_shell, sink) = monitored(port);
    wait_for("the first sample", || !stats(&sink).is_empty());
    let stat = echo.files.lock().unwrap().files.remove("/proc/stat").unwrap();
    wait_for("the reason", || !unavailable(&sink).is_empty());
    assert_eq!(unavailable(&sink), ["/proc/stat cannot be read; restarting: SFTP: /proc/stat cannot be read; shell: the server refused to run a command"], "the last sample is not left looking live");
    wait_for("another try", || echo.execs.lock().unwrap().len() >= 2);
    assert_eq!(unavailable(&sink).len(), 1, "said once, however many tries");
    echo.files.lock().unwrap().files.insert("/proc/stat".into(), stat);
    wait_for("samples again", || stats(&sink).len() >= 2);
    assert_eq!(unavailable(&sink).len(), 1);
}

/// A link that stalls for longer than a start may take, here while the restart's channel opens:
/// stats are said to be unavailable meanwhile, and come back once the link answers.
#[test]
fn after_a_stall_the_monitor_comes_back() {
    let (port, echo) = runtime().block_on(serve_echo(None));
    linux_files(&echo.files);
    let (_shell, sink) = monitored(port);
    wait_for("the first sample", || !stats(&sink).is_empty());
    *echo.stall.lock().unwrap() = Duration::from_secs(12);
    echo.files.lock().unwrap().fail_next_open = Some("/proc/stat".into());
    wait_up_to("samples after the stall", Duration::from_secs(20), || stats(&sink).len() >= 2);
    assert_eq!(unavailable(&sink), ["/proc/stat cannot be read; restarting: no answer within 10 s"]);
}

/// A dropped link fails the monitor's reads: it must neither start again nor say stats are
/// unavailable, which would replace the last sample while the session reconnects.
#[test]
fn when_the_connection_closes_the_monitor_just_ends() {
    let (port, files) = runtime().block_on(serve_files(None));
    linux_files(&files);
    let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
    let (handle, _hops) = runtime().block_on(connect(&target(port, "secret"), verifier, &Quiet)).unwrap();
    let handle = Arc::new(handle);
    let sink = Arc::new(Collect::default());
    let collector = {
        let _runtime = runtime().enter();
        crate::monitor::spawn(handle.clone(), Duration::from_secs(1), sink.clone())
    };
    wait_for("the first sample", || !stats(&sink).is_empty());
    runtime().block_on(async {
        let channel = handle.channel_open_session().await.unwrap();
        channel.data(&b"drop\r"[..]).await.unwrap();
    });
    let ended = runtime().block_on(async { tokio::time::timeout(Duration::from_secs(5), collector).await });
    assert!(matches!(ended, Ok(Ok(()))), "the monitor ends by itself: {ended:?}");
    assert!(handle.is_closed());
    assert!(unavailable(&sink).is_empty(), "{:?}", unavailable(&sink));
}

#[test]
fn without_sftp_or_a_shell_the_monitor_says_why_once_and_types_nothing() {
    let (port, echo) = runtime().block_on(serve_echo(Some(0)));
    let (_shell, sink) = monitored(port);
    wait_for("the reason", || !unavailable(&sink).is_empty());
    assert_eq!(unavailable(&sink), ["SFTP: the server has no SFTP; shell: the server refused to run a command"]);
    assert!(stats(&sink).is_empty());
    let execs: Vec<(String, Vec<u8>)> = echo.execs.lock().unwrap().values().cloned().collect();
    assert_eq!(execs.len(), 1);
    assert!(execs[0].0.contains("/proc/stat"), "the script is the command, which a server that is not a shell refuses: {}", execs[0].0);
    assert!(execs[0].1.is_empty(), "nothing is sent as input to it");
    wait_for("the refused channels to close", || echo.open.lock().unwrap().len() == 1);
}

/// Each server accepts a single key exchange: the post-quantum ones OpenSSH 9.9+ and 8.5+ offer,
/// and plain curve25519 for servers that have neither.
#[test]
fn the_key_exchange_is_post_quantum_when_the_server_has_it_and_curve25519_otherwise() {
    for kex in [russh::kex::MLKEM768X25519_SHA256, russh::kex::SNTRUP761X25519_SHA512_OPENSSH, russh::kex::CURVE25519] {
        let preferred = Preferred { kex: Cow::Owned(vec![kex]), ..Preferred::default() };
        let (port, _) = runtime().block_on(listen_offering(new_echo(None), preferred));
        let verifier: Arc<dyn Verifier> = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
        let connected = runtime().block_on(async { tokio::time::timeout(Duration::from_secs(10), connect(&target(port, "secret"), verifier, &Quiet)).await });
        assert!(matches!(connected, Ok(Ok(_))), "{} was not agreed on", kex.as_ref());
    }
}

/// Signs in with the running ssh-agent against a real server, only when one is configured:
/// `TERMIO_AGENT_TARGET=user@host:port` with `SSH_AUTH_SOCK` (or OpenSSH's pipe on Windows).
#[test]
fn the_ssh_agent_signs_in_against_a_real_server() {
    let Ok(destination) = std::env::var("TERMIO_AGENT_TARGET") else {
        eprintln!("skipped: no TERMIO_AGENT_TARGET");
        return;
    };
    let (user, rest) = destination.split_once('@').expect("user@host:port");
    let (host, port) = rest.rsplit_once(':').expect("host:port");
    let target = Target { host: host.into(), port: port.parse().unwrap(), user: user.into(), auth: vec![Auth::Agent], jump: None, forwards: Vec::new(), monitor: Monitor { enabled: false, ..Monitor::default() } };
    struct Trust;
    impl Verifier for Trust {
        fn verify(&self, _key: HostKey, answer: oneshot::Sender<bool>) {
            let _ = answer.send(true);
        }
    }
    let output = runtime().block_on(exec_until(&target, Arc::new(Trust), "echo AGENT-$((20+3))", "AGENT-23")).expect("signed in with the agent");
    assert!(output.contains("AGENT-23"));
}
