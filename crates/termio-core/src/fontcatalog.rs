//! The fonts the terminal font picker always offers, installed on request from their official
//! releases: every download is pinned by size and SHA-256, and fonts go in per user (no
//! elevation) on desktop Windows. Elsewhere a catalog font that is missing is shown as unavailable.

use crate::events;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{RecvTimeoutError, sync_channel};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// How a download holds its font files.
pub enum Format {
    /// The body is the font file, installed under this name.
    File(&'static str),
    /// The body is the font file in base64 (googlesource serves files so), installed under this name.
    Base64File(&'static str),
    /// A zip archive: each entry and the name it is installed under.
    Zip(&'static [(&'static str, &'static str)]),
}

pub struct Download {
    pub url: &'static str,
    /// Of the font file for a base64 body, of the body otherwise.
    pub sha256: &'static str,
    /// Bytes of the body as served: the progress of a package, and the most a download may send.
    pub size: u64,
    pub format: Format,
}

/// What one install fetches: every style of the family the terminal draws (regular, italic, bold).
pub struct Package {
    pub downloads: &'static [Download],
}

pub struct CatalogFont {
    /// What the picker shows.
    pub name: &'static str,
    pub family: &'static str,
    pub weight: u16,
    pub package: &'static Package,
}

/// SIL OFL 1.1.
const SOURCE_CODE_PRO: Package = Package {
    downloads: &[Download {
        url: "https://github.com/adobe-fonts/source-code-pro/releases/download/2.042R-u/1.062R-i/1.026R-vf/TTF-source-code-pro-2.042R-u_1.062R-i.zip",
        sha256: "0c85bac90d15c040b82939aa92bc8404420fccc02e37bbcb9c93a7f21abb52c6",
        size: 1_294_648,
        format: Format::Zip(&[
            ("TTF/SourceCodePro-Regular.ttf", "SourceCodePro-Regular.ttf"),
            ("TTF/SourceCodePro-It.ttf", "SourceCodePro-It.ttf"),
            ("TTF/SourceCodePro-Medium.ttf", "SourceCodePro-Medium.ttf"),
            ("TTF/SourceCodePro-MediumIt.ttf", "SourceCodePro-MediumIt.ttf"),
            ("TTF/SourceCodePro-Bold.ttf", "SourceCodePro-Bold.ttf"),
            ("TTF/SourceCodePro-BoldIt.ttf", "SourceCodePro-BoldIt.ttf"),
        ]),
    }],
};

/// SIL OFL 1.1; mozilla/Fira publishes no release archive, so the files of the 4.202 tag.
const FIRA_MONO: Package = Package {
    downloads: &[
        Download {
            url: "https://raw.githubusercontent.com/mozilla/Fira/48a8d0a0354e933c0d1cfcf9feb07ccb00eb6fa9/ttf/FiraMono-Regular.ttf",
            sha256: "8c86f2963208a353c3435e28ecb38a99ab68f14d7433ba00c1822cef9a9c1b44",
            size: 174_632,
            format: Format::File("FiraMono-Regular.ttf"),
        },
        Download {
            url: "https://raw.githubusercontent.com/mozilla/Fira/48a8d0a0354e933c0d1cfcf9feb07ccb00eb6fa9/ttf/FiraMono-Medium.ttf",
            sha256: "5f9173ce3d05fadef74c7eed06570d54e4f75bd0cd9860726fb2987a7f848292",
            size: 173_516,
            format: Format::File("FiraMono-Medium.ttf"),
        },
        Download {
            url: "https://raw.githubusercontent.com/mozilla/Fira/48a8d0a0354e933c0d1cfcf9feb07ccb00eb6fa9/ttf/FiraMono-Bold.ttf",
            sha256: "2a28efd740e8da1da75d40ac79f0db4f60a0f1aead0b15ca16b4694a11b45fc6",
            size: 206_548,
            format: Format::File("FiraMono-Bold.ttf"),
        },
    ],
};

/// SIL OFL 1.1, from Google's upstream repository (the static faces of v3.000).
const INCONSOLATA: Package = Package {
    downloads: &[Download {
        url: "https://github.com/googlefonts/Inconsolata/releases/download/v3.000/fonts_ttf.zip",
        sha256: "626e8ee07501dbb544b50aa59ac2e4b9ec86b810670158a59c7a3cbaf475548a",
        size: 4_019_918,
        format: Format::Zip(&[("fonts/ttf/Inconsolata-Regular.ttf", "Inconsolata-Regular.ttf"), ("fonts/ttf/Inconsolata-Bold.ttf", "Inconsolata-Bold.ttf")]),
    }],
};

/// SIL OFL 1.1, from Mark Simonson's site.
const ANONYMOUS_PRO: Package = Package {
    downloads: &[Download {
        url: "https://www.marksimonson.com/assets/content/fonts/AnonymousPro-1_002.zip",
        sha256: "6d165fd08fe2827f38656c26f644eb1f5d6a0f1cb067cb758c7f295a333eb112",
        size: 284_900,
        format: Format::Zip(&[
            ("AnonymousPro-1.002.001/Anonymous Pro.ttf", "AnonymousPro-Regular.ttf"),
            ("AnonymousPro-1.002.001/Anonymous Pro I.ttf", "AnonymousPro-Italic.ttf"),
            ("AnonymousPro-1.002.001/Anonymous Pro B.ttf", "AnonymousPro-Bold.ttf"),
            ("AnonymousPro-1.002.001/Anonymous Pro BI.ttf", "AnonymousPro-BoldItalic.ttf"),
        ]),
    }],
};

/// Ubuntu Font Licence 1.0, from Canonical's asset server.
const UBUNTU_MONO: Package = Package {
    downloads: &[Download {
        url: "https://assets.ubuntu.com/v1/fad7939b-ubuntu-font-family-0.83.zip",
        sha256: "456d7d42797febd0d7d4cf1b782a2e03680bb4a5ee43cc9d06bda172bac05b42",
        size: 2_092_263,
        format: Format::Zip(&[
            ("ubuntu-font-family-0.83/UbuntuMono-R.ttf", "UbuntuMono-R.ttf"),
            ("ubuntu-font-family-0.83/UbuntuMono-RI.ttf", "UbuntuMono-RI.ttf"),
            ("ubuntu-font-family-0.83/UbuntuMono-B.ttf", "UbuntuMono-B.ttf"),
            ("ubuntu-font-family-0.83/UbuntuMono-BI.ttf", "UbuntuMono-BI.ttf"),
        ]),
    }],
};

/// Apache 2.0, from the Android Open Source Project (it has a single style).
const DROID_SANS_MONO: Package = Package {
    downloads: &[Download {
        url: "https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-14.0.0_r1/data/fonts/DroidSansMono.ttf?format=TEXT",
        sha256: "db19a1fdaba41cc4a2fec0330e5c15e71c6dd68a3ef074f4f28268828b45c862",
        size: 144_172,
        format: Format::Base64File("DroidSansMono.ttf"),
    }],
};

/// Bitstream Vera licence with DejaVu changes in the public domain.
const DEJAVU_SANS_MONO: Package = Package {
    downloads: &[Download {
        url: "https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.zip",
        sha256: "7576310b219e04159d35ff61dd4a4ec4cdba4f35c00e002a136f00e96a908b0a",
        size: 5_522_795,
        format: Format::Zip(&[
            ("dejavu-fonts-ttf-2.37/ttf/DejaVuSansMono.ttf", "DejaVuSansMono.ttf"),
            ("dejavu-fonts-ttf-2.37/ttf/DejaVuSansMono-Oblique.ttf", "DejaVuSansMono-Oblique.ttf"),
            ("dejavu-fonts-ttf-2.37/ttf/DejaVuSansMono-Bold.ttf", "DejaVuSansMono-Bold.ttf"),
            ("dejavu-fonts-ttf-2.37/ttf/DejaVuSansMono-BoldOblique.ttf", "DejaVuSansMono-BoldOblique.ttf"),
        ]),
    }],
};

/// ParaType Free Font License 1.3 (free use and redistribution), from ParaType's server.
const PT_MONO: Package = Package {
    downloads: &[Download {
        url: "https://info.paratype.ru/wp-content/uploads/2019/07/ptmono.zip",
        sha256: "741b1457066d69f045ac5196a512c2c1ca7900645b97bcb7280576d34e540af3",
        size: 176_452,
        format: Format::Zip(&[("PTM55F.ttf", "PTM55F.ttf"), ("PTM75F.ttf", "PTM75F.ttf")]),
    }],
};

/// SIL OFL 1.1. Microsoft ships Cascadia Code and Mono only in this 150 MB archive.
const CASCADIA: Package = Package {
    downloads: &[Download {
        url: "https://github.com/microsoft/cascadia-code/releases/download/v2407.24/CascadiaCode-2407.24.zip",
        sha256: "e67a68ee3386db63f48b9054bd196ea752bc6a4ebb4df35adce6733da50c8474",
        size: 150_454_761,
        format: Format::Zip(&[
            ("ttf/static/CascadiaCode-Regular.ttf", "CascadiaCode-Regular.ttf"),
            ("ttf/static/CascadiaCode-Italic.ttf", "CascadiaCode-Italic.ttf"),
            ("ttf/static/CascadiaCode-Bold.ttf", "CascadiaCode-Bold.ttf"),
            ("ttf/static/CascadiaCode-BoldItalic.ttf", "CascadiaCode-BoldItalic.ttf"),
            ("ttf/static/CascadiaMono-Regular.ttf", "CascadiaMono-Regular.ttf"),
            ("ttf/static/CascadiaMono-Italic.ttf", "CascadiaMono-Italic.ttf"),
            ("ttf/static/CascadiaMono-Bold.ttf", "CascadiaMono-Bold.ttf"),
            ("ttf/static/CascadiaMono-BoldItalic.ttf", "CascadiaMono-BoldItalic.ttf"),
        ]),
    }],
};

/// SIL OFL 1.1 (it has no italics).
const FIRA_CODE: Package = Package {
    downloads: &[Download {
        url: "https://github.com/tonsky/FiraCode/releases/download/6.2/Fira_Code_v6.2.zip",
        sha256: "0949915ba8eb24d89fd93d10a7ff623f42830d7c5ffc3ecbf960e4ecad3e3e79",
        size: 2_462_987,
        format: Format::Zip(&[("ttf/FiraCode-Regular.ttf", "FiraCode-Regular.ttf"), ("ttf/FiraCode-Bold.ttf", "FiraCode-Bold.ttf")]),
    }],
};

/// SIL OFL 1.1.
const JETBRAINS_MONO: Package = Package {
    downloads: &[Download {
        url: "https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip",
        sha256: "6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf",
        size: 5_622_857,
        format: Format::Zip(&[
            ("fonts/ttf/JetBrainsMono-Regular.ttf", "JetBrainsMono-Regular.ttf"),
            ("fonts/ttf/JetBrainsMono-Italic.ttf", "JetBrainsMono-Italic.ttf"),
            ("fonts/ttf/JetBrainsMono-Bold.ttf", "JetBrainsMono-Bold.ttf"),
            ("fonts/ttf/JetBrainsMono-BoldItalic.ttf", "JetBrainsMono-BoldItalic.ttf"),
        ]),
    }],
};

/// Apache 2.0; the repository has no releases, so the v1.2.1 archive of a pinned commit. The
/// medium line spacing (LG M) of the three it comes in.
const MESLO: Package = Package {
    downloads: &[Download {
        url: "https://raw.githubusercontent.com/andreberg/Meslo-Font/09a431d546d211130352c28eb0466e5d7d5aeaf0/dist/v1.2.1/Meslo%20LG%20v1.2.1.zip",
        sha256: "d0bcb7668dda8fa1a0f8162d626adb434c32854e243b5bd52a717cf569af08d0",
        size: 2_875_367,
        format: Format::Zip(&[
            ("Meslo LG v1.2.1/MesloLGM-Regular.ttf", "MesloLGM-Regular.ttf"),
            ("Meslo LG v1.2.1/MesloLGM-Italic.ttf", "MesloLGM-Italic.ttf"),
            ("Meslo LG v1.2.1/MesloLGM-Bold.ttf", "MesloLGM-Bold.ttf"),
            ("Meslo LG v1.2.1/MesloLGM-BoldItalic.ttf", "MesloLGM-BoldItalic.ttf"),
        ]),
    }],
};

pub const CATALOG: &[CatalogFont] = &[
    CatalogFont { name: "Source Code Pro", family: "Source Code Pro", weight: 400, package: &SOURCE_CODE_PRO },
    CatalogFont { name: "Source Code Pro Medium", family: "Source Code Pro", weight: 500, package: &SOURCE_CODE_PRO },
    CatalogFont { name: "Fira Mono", family: "Fira Mono", weight: 400, package: &FIRA_MONO },
    CatalogFont { name: "Fira Mono Medium", family: "Fira Mono", weight: 500, package: &FIRA_MONO },
    CatalogFont { name: "Inconsolata", family: "Inconsolata", weight: 400, package: &INCONSOLATA },
    CatalogFont { name: "Anonymous Pro", family: "Anonymous Pro", weight: 400, package: &ANONYMOUS_PRO },
    CatalogFont { name: "Ubuntu Mono", family: "Ubuntu Mono", weight: 400, package: &UBUNTU_MONO },
    CatalogFont { name: "Droid Sans Mono", family: "Droid Sans Mono", weight: 400, package: &DROID_SANS_MONO },
    CatalogFont { name: "DejaVu Sans Mono", family: "DejaVu Sans Mono", weight: 400, package: &DEJAVU_SANS_MONO },
    CatalogFont { name: "PT Mono", family: "PT Mono", weight: 400, package: &PT_MONO },
    CatalogFont { name: "Cascadia Code", family: "Cascadia Code", weight: 400, package: &CASCADIA },
    CatalogFont { name: "Cascadia Mono", family: "Cascadia Mono", weight: 400, package: &CASCADIA },
    CatalogFont { name: "Fira Code", family: "Fira Code", weight: 400, package: &FIRA_CODE },
    CatalogFont { name: "JetBrains Mono", family: "JetBrains Mono", weight: 400, package: &JETBRAINS_MONO },
    CatalogFont { name: "Meslo", family: "Meslo LG M", weight: 400, package: &MESLO },
];

/// One choice of the font picker.
#[derive(Debug, PartialEq, Serialize)]
pub struct Entry {
    pub name: String,
    pub family: String,
    pub weight: u16,
    pub installed: bool,
    /// Missing here, and this device can install it.
    pub installable: bool,
}

/// Installing needs the per-user font folder and registry of desktop Windows.
const CAN_INSTALL: bool = cfg!(windows);

/// The catalog and the installed monospace families, by name. A catalog font is installed when
/// its family is (a regular weight is whatever the family calls regular) and, for another weight,
/// when a face of that weight is.
pub fn entries(installed: &[String], has_face: impl Fn(&str, u16) -> bool, can_install: bool) -> Vec<Entry> {
    let has_family = |family: &str| installed.iter().any(|name| name.eq_ignore_ascii_case(family));
    let mut entries: Vec<Entry> = CATALOG
        .iter()
        .map(|font| {
            let installed = has_family(font.family) && (font.weight == 400 || has_face(font.family, font.weight));
            Entry { name: font.name.into(), family: font.family.into(), weight: font.weight, installed, installable: !installed && can_install }
        })
        .collect();
    entries.extend(
        installed
            .iter()
            .filter(|family| !CATALOG.iter().any(|font| font.family.eq_ignore_ascii_case(family)))
            .map(|family| Entry { name: family.clone(), family: family.clone(), weight: 400, installed: true, installable: false }),
    );
    entries.sort_by_key(|entry| entry.name.to_lowercase());
    entries
}

/// The picker's choices with what is installed now.
pub fn list() -> Vec<Entry> {
    // What an install cut short by a crash left (a user's font moved aside) is repaired on the
    // first look, not only when another font happens to be installed.
    static CLEANED: std::sync::Once = std::sync::Once::new();
    CLEANED.call_once(|| {
        if let Ok((dir, _)) = platform() {
            clean_stale(&dir, process_alive);
        }
    });
    let fonts = crate::surface::fonts().lock().unwrap_or_else(|p| p.into_inner());
    entries(&fonts.monospace_families(), |family, weight| fonts.has_face(family, weight), CAN_INSTALL)
}

/// The error of an install stopped by [`cancel_install`].
pub const CANCELLED: &str = "cancelled";

pub trait Downloader {
    /// Writes the body at `url` to `out`, with `progress` getting the bytes received so far.
    /// Fails once `cancel` is set, or when the body runs past `limit` bytes.
    fn fetch(&self, url: &str, limit: u64, out: &mut dyn Write, progress: &mut dyn FnMut(u64), cancel: &AtomicBool) -> Result<(), String>;
}

/// Where installed fonts are listed so that apps find them.
pub trait FontSystem {
    /// The file listed under `name`, if any.
    fn value(&self, name: &str) -> Option<String>;
    fn set_value(&mut self, name: &str, path: &Path) -> Result<(), String>;
    /// Puts back what `set_value` replaced: the previous file, or nothing.
    fn restore_value(&mut self, name: &str, previous: Option<&str>);
    /// Makes the font usable to running apps.
    fn load(&mut self, path: &Path) -> Result<(), String>;
    fn unload(&mut self, path: &Path);
    /// Every font of an install is in: running apps may look again.
    fn announce(&mut self) {}
}

/// What Windows lists a font file under.
fn value_name(file: &str) -> String {
    format!("{} (TrueType)", Path::new(file).file_stem().map_or(file.into(), |stem| stem.to_string_lossy()))
}

/// Whether `name` already lists the font file at `path`.
fn listed(system: &dyn FontSystem, name: &str, path: &Path) -> bool {
    system.value(name).is_some_and(|value| Path::new(&value) == path)
}

/// The names a package's font files are installed under.
fn file_names(package: &Package) -> impl Iterator<Item = &'static str> + '_ {
    package.downloads.iter().flat_map(|download| match download.format {
        Format::File(name) | Format::Base64File(name) => vec![name],
        Format::Zip(entries) => entries.iter().map(|&(_, name)| name).collect(),
    })
}

#[derive(Debug, PartialEq)]
pub enum Step {
    /// Over the whole package.
    Downloading { received: u64, total: u64 },
    Installing,
}

fn hex(digest: &[u8]) -> String {
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn at(path: &Path) -> impl Fn(std::io::Error) -> String + '_ {
    move |error| format!("{}: {error}", path.display())
}

const TEMP_SUFFIX: &str = ".termio-tmp";
const BACKUP_SUFFIX: &str = ".termio-backup";
/// A replaced font a finished install could not delete (in use): only ever deleted, never put back.
const OLD_SUFFIX: &str = ".termio-old";

/// A file in the fonts folder under a name no other install uses (`.<name>.<pid>-<n><suffix>`),
/// removed when dropped unless it was renamed away or kept.
struct Temp(PathBuf);

impl Temp {
    fn named(dir: &Path, name: &str, suffix: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        Self(dir.join(format!(".{name}.{}-{}{suffix}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))))
    }

    /// A download or a font file waiting to be put in place.
    fn new(dir: &Path, name: &str) -> Self {
        Self::named(dir, name, TEMP_SUFFIX)
    }

    /// A font file moved aside for the one replacing it.
    fn backup(dir: &Path, name: &str) -> Self {
        Self::named(dir, name, BACKUP_SUFFIX)
    }

    /// Leaves the file where it is.
    fn keep(mut self) {
        self.0 = PathBuf::new();
    }

    /// A backup after its install succeeded: deleted, or when still in use renamed so a later
    /// clean-up deletes it rather than putting the older font back over the new one.
    fn retire(self, dir: &Path, name: &str) {
        if std::fs::remove_file(&self.0).is_ok() {
            return self.keep();
        }
        let old = Self::named(dir, name, OLD_SUFFIX);
        if std::fs::rename(&self.0, &old.0).is_ok() {
            old.keep();
        }
        self.keep();
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

/// The installed name and the process of a file [`Temp`] made, and whether it is a backup to put back.
fn temp_owner(file_name: &str) -> Option<(&str, u32, bool)> {
    let (rest, backup) = match file_name.strip_suffix(TEMP_SUFFIX).or_else(|| file_name.strip_suffix(OLD_SUFFIX)) {
        Some(rest) => (rest, false),
        None => (file_name.strip_suffix(BACKUP_SUFFIX)?, true),
    };
    let (name, tag) = rest.strip_prefix('.')?.rsplit_once('.')?;
    let (pid, count) = tag.split_once('-')?;
    count.parse::<u64>().ok()?;
    Some((name, pid.parse().ok()?, backup))
}

/// Clears what installs that never finished (their process is gone) left in `dir`: downloads and
/// staged files are removed, and each font moved aside is put back, as their rollback would have.
/// A file that cannot be moved yet (in use) stays for the next time.
fn clean_stale(dir: &Path, alive: impl Fn(u32) -> bool) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some((name, pid, backup)) = file_name.to_str().and_then(temp_owner) else { continue };
        if alive(pid) {
            continue;
        }
        let _ = if backup { std::fs::rename(entry.path(), dir.join(name)) } else { std::fs::remove_file(entry.path()) };
    }
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, E_ACCESSDENIED, STILL_ACTIVE};
    use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: the handle is closed before returning; the exit code is a local.
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(process) => {
                let mut code = 0;
                let running = GetExitCodeProcess(process, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
                let _ = CloseHandle(process);
                running
            }
            // A process this user may not look into is running all the same.
            Err(error) => error.code() == E_ACCESSDENIED,
        }
    }
}

#[cfg(not(windows))]
fn process_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

/// Hashes what goes through it.
struct Hashing<W> {
    inner: W,
    hasher: Sha256,
}

impl<W: Write> Write for Hashing<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.hasher.update(&buf[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// Downloads one file of a package into `dir`, checks it against its pin and returns the font
/// files it holds, each in a temporary file there with the name it is installed as.
fn stage(download: &Download, downloader: &dyn Downloader, dir: &Path, progress: &mut dyn FnMut(u64), cancel: &AtomicBool) -> Result<Vec<(Temp, &'static str)>, String> {
    let body = Temp::new(dir, "download");
    let mut out = Hashing { inner: std::io::BufWriter::new(File::create(&body.0).map_err(at(&body.0))?), hasher: Sha256::new() };
    downloader.fetch(download.url, download.size, &mut out, progress, cancel)?;
    out.flush().map_err(at(&body.0))?;
    let Hashing { inner, hasher } = out;
    drop(inner);
    let checked = |digest: String| if digest == download.sha256 { Ok(()) } else { Err(format!("{} does not match its pinned SHA-256 (got {digest})", download.url)) };
    match download.format {
        Format::File(name) => {
            checked(hex(&hasher.finalize()))?;
            Ok(vec![(body, name)])
        }
        Format::Base64File(name) => {
            use base64::Engine;
            let text: Vec<u8> = std::fs::read(&body.0).map_err(at(&body.0))?.into_iter().filter(|byte| !byte.is_ascii_whitespace()).collect();
            let data = base64::engine::general_purpose::STANDARD.decode(text).map_err(|error| format!("{}: {error}", download.url))?;
            checked(hex(&Sha256::digest(&data)))?;
            let file = Temp::new(dir, name);
            std::fs::write(&file.0, data).map_err(at(&file.0))?;
            Ok(vec![(file, name)])
        }
        Format::Zip(entries) => {
            checked(hex(&hasher.finalize()))?;
            let mut archive = zip::ZipArchive::new(File::open(&body.0).map_err(at(&body.0))?).map_err(|error| format!("{}: {error}", download.url))?;
            entries
                .iter()
                .map(|&(entry, name)| {
                    let mut source = archive.by_name(entry).map_err(|error| format!("{entry}: {error}"))?;
                    let file = Temp::new(dir, name);
                    let mut target = File::create(&file.0).map_err(at(&file.0))?;
                    std::io::copy(&mut source, &mut target).map_err(at(&file.0))?;
                    Ok((file, name))
                })
                .collect()
        }
    }
}

/// What an install changed, to undo when a later step fails.
enum Done {
    /// A font file put in place, and the different one it replaced.
    Placed { path: PathBuf, backup: Option<Temp> },
    /// A name now listing a font file, and what it listed before.
    Listed { name: String, previous: Option<String> },
    Loaded { path: PathBuf },
}

/// Puts the staged files in place and registers them. A file already there with the same bytes
/// stays as it is: it may be in use (memory-mapped), which forbids replacing it; a name already
/// listing its file stays as it is too.
fn commit(staged: Vec<(Temp, &'static str)>, dir: &Path, system: &mut dyn FontSystem, done: &mut Vec<Done>) -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::new();
    for (temp, name) in staged {
        let path = dir.join(name);
        let same = std::fs::read(&path).is_ok_and(|old| std::fs::read(&temp.0).is_ok_and(|new| new == old));
        if !same {
            let backup = if path.exists() {
                let backup = Temp::backup(dir, name);
                std::fs::rename(&path, &backup.0).map_err(at(&path))?;
                Some(backup)
            } else {
                None
            };
            done.push(Done::Placed { path: path.clone(), backup });
            std::fs::rename(&temp.0, &path).map_err(at(&path))?;
        }
        let value = value_name(name);
        if !listed(system, &value, &path) {
            let previous = system.value(&value);
            system.set_value(&value, &path)?;
            done.push(Done::Listed { name: value, previous });
            system.load(&path)?;
            done.push(Done::Loaded { path: path.clone() });
        }
        paths.push(path);
    }
    Ok(paths)
}

fn roll_back(done: Vec<Done>, system: &mut dyn FontSystem) {
    for step in done.into_iter().rev() {
        match step {
            Done::Loaded { path } => system.unload(&path),
            Done::Listed { name, previous } => system.restore_value(&name, previous.as_deref()),
            Done::Placed { path, backup } => {
                let _ = std::fs::remove_file(&path);
                // The user's font stays in its backup when it cannot go back (the new file is
                // in use): cleaning stale files puts it back later.
                if let Some(backup) = backup
                    && std::fs::rename(&backup.0, &path).is_err()
                {
                    backup.keep();
                }
            }
        }
    }
}

/// One per package: two installs of it (Fira Mono and Fira Mono Medium) run one at a time.
struct PackageLock {
    busy: Mutex<bool>,
    freed: Condvar,
}

/// A package's install in progress; dropping it lets the next one start.
struct Held(Arc<PackageLock>);

impl Drop for Held {
    fn drop(&mut self) {
        *self.0.busy.lock().unwrap_or_else(|p| p.into_inner()) = false;
        self.0.freed.notify_all();
    }
}

/// Waits for the install of `package` ahead of this one, if any; a cancel ends the wait.
fn hold(package: &Package, cancel: &AtomicBool) -> Result<Held, String> {
    type Locks = Vec<(&'static str, Arc<PackageLock>)>;
    static LOCKS: Mutex<Locks> = Mutex::new(Vec::new());
    let lock = {
        let key = package.downloads[0].url;
        let mut locks = LOCKS.lock().unwrap_or_else(|p| p.into_inner());
        match locks.iter().find(|(url, _)| *url == key) {
            Some((_, lock)) => lock.clone(),
            None => {
                let lock = Arc::new(PackageLock { busy: Mutex::new(false), freed: Condvar::new() });
                locks.push((key, lock.clone()));
                lock
            }
        }
    };
    {
        let mut busy = lock.busy.lock().unwrap_or_else(|p| p.into_inner());
        while *busy {
            if cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            // Woken when the install ahead ends; the timeout is how soon a cancel is seen.
            busy = lock.freed.wait_timeout(busy, Duration::from_millis(100)).unwrap_or_else(|p| p.into_inner()).0;
        }
        *busy = true;
    }
    Ok(Held(lock))
}

/// Downloads `package` into `dir`, checking every download against its pins, then puts its font
/// files in place and registers them. Nothing is put in place until every download checks out,
/// and a failure while putting them in place undoes what was done. A package whose files are
/// all in place and listed already (another font of it was installed) downloads nothing.
pub fn install(
    package: &Package,
    downloader: &dyn Downloader,
    dir: &Path,
    system: &mut dyn FontSystem,
    progress: &mut dyn FnMut(Step),
    cancel: &AtomicBool,
) -> Result<Vec<PathBuf>, String> {
    let _held = hold(package, cancel)?;
    let installed: Vec<PathBuf> = file_names(package).map(|name| dir.join(name)).collect();
    if file_names(package).zip(&installed).all(|(name, path)| path.exists() && listed(system, &value_name(name), path)) {
        return Ok(installed);
    }
    let total = package.downloads.iter().map(|download| download.size).sum();
    std::fs::create_dir_all(dir).map_err(at(dir))?;
    let mut staged = Vec::new();
    let mut before = 0;
    for download in package.downloads {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        staged.extend(stage(download, downloader, dir, &mut |received| progress(Step::Downloading { received: before + received, total }), cancel)?);
        before += download.size;
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(CANCELLED.into());
    }
    progress(Step::Installing);
    let mut done = Vec::new();
    match commit(staged, dir, system, &mut done) {
        Ok(paths) => {
            system.announce();
            for step in done {
                if let Done::Placed { path, backup: Some(backup) } = step
                    && let Some(name) = path.file_name().and_then(|name| name.to_str())
                {
                    backup.retire(dir, name);
                }
            }
            Ok(paths)
        }
        Err(error) => {
            roll_back(done, system);
            Err(error)
        }
    }
}

/// Downloads over HTTPS with ureq.
pub struct Http {
    /// How long the server may send nothing before the download fails.
    pub stall: Duration,
}

enum Chunk {
    Data(Vec<u8>),
    End,
    Failed(String),
}

impl Downloader for Http {
    fn fetch(&self, url: &str, limit: u64, out: &mut dyn Write, progress: &mut dyn FnMut(u64), cancel: &AtomicBool) -> Result<(), String> {
        let (tx, rx) = sync_channel(8);
        let (owned, stall) = (url.to_owned(), self.stall);
        // The reads run on a thread of their own so that a cancel need not wait out a stalled
        // read; the read timeout ends that thread too.
        std::thread::spawn(move || {
            let agent: ureq::Agent = ureq::Agent::config_builder().timeout_connect(Some(stall)).timeout_recv_response(Some(stall)).timeout_per_read(Some(stall)).build().into();
            let result = agent.get(&owned).call().map_err(|error| error.to_string()).and_then(|response| {
                let mut reader = response.into_body().into_reader();
                loop {
                    let mut chunk = vec![0; 64 * 1024];
                    let read = reader.read(&mut chunk).map_err(|error| error.to_string())?;
                    if read == 0 {
                        return Ok(());
                    }
                    chunk.truncate(read);
                    if tx.send(Chunk::Data(chunk)).is_err() {
                        return Ok(());
                    }
                }
            });
            let _ = tx.send(result.map_or_else(Chunk::Failed, |()| Chunk::End));
        });
        let mut received = 0;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(Chunk::Data(chunk)) => {
                    received += chunk.len() as u64;
                    if received > limit {
                        return Err(format!("{url} is larger than its pinned size"));
                    }
                    out.write_all(&chunk).map_err(|error| format!("{url}: {error}"))?;
                    progress(received);
                }
                Ok(Chunk::End) => return Ok(()),
                Ok(Chunk::Failed(error)) => return Err(format!("{url}: {error}")),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Err(format!("{url}: the download stopped")),
            }
        }
    }
}

/// The per-user fonts folder and registry key, with GDI told of each font at once.
#[cfg(windows)]
struct WindowsFonts;

#[cfg(windows)]
const FONTS_KEY: &str = r"Software\Microsoft\Windows NT\CurrentVersion\Fonts";

#[cfg(windows)]
fn set_font_value(name: &str, file: &std::ffi::OsStr) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegSetKeyValueW};
    use windows::core::HSTRING;
    let value: Vec<u16> = file.encode_wide().chain(Some(0)).collect();
    // SAFETY: every pointer is to a NUL-terminated buffer that outlives the call.
    let status = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(FONTS_KEY), &HSTRING::from(name), REG_SZ.0, Some(value.as_ptr().cast()), (value.len() * 2) as u32) };
    status.ok().map_err(|error| format!("could not register {name}: {error}"))
}

#[cfg(windows)]
impl FontSystem for WindowsFonts {
    fn value(&self, name: &str) -> Option<String> {
        use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_SZ, RegGetValueW};
        use windows::core::HSTRING;
        let (key, name) = (HSTRING::from(FONTS_KEY), HSTRING::from(name));
        let mut size = 0u32;
        // SAFETY: the first call only reads the size; the second writes at most `size` bytes
        // into a buffer of that size.
        unsafe {
            RegGetValueW(HKEY_CURRENT_USER, &key, &name, RRF_RT_REG_SZ, None, None, Some(&mut size)).ok().ok()?;
            let mut buffer = vec![0u16; (size as usize).div_ceil(2)];
            RegGetValueW(HKEY_CURRENT_USER, &key, &name, RRF_RT_REG_SZ, None, Some(buffer.as_mut_ptr().cast()), Some(&mut size)).ok().ok()?;
            buffer.truncate(buffer.iter().position(|&unit| unit == 0).unwrap_or(buffer.len()));
            Some(String::from_utf16_lossy(&buffer))
        }
    }

    fn set_value(&mut self, name: &str, path: &Path) -> Result<(), String> {
        set_font_value(name, path.as_os_str())
    }

    fn restore_value(&mut self, name: &str, previous: Option<&str>) {
        use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteKeyValueW};
        use windows::core::HSTRING;
        match previous {
            Some(previous) => {
                let _ = set_font_value(name, std::ffi::OsStr::new(previous));
            }
            // SAFETY: NUL-terminated strings.
            None => {
                let _ = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(FONTS_KEY), &HSTRING::from(name)) };
            }
        }
    }

    fn load(&mut self, path: &Path) -> Result<(), String> {
        use windows::Win32::Graphics::Gdi::AddFontResourceW;
        use windows::core::HSTRING;
        // The registry brings it back at sign-in; this makes it usable to running apps now.
        // SAFETY: a NUL-terminated path.
        if unsafe { AddFontResourceW(&HSTRING::from(path.as_os_str())) } == 0 {
            return Err(format!("Windows could not load {}", path.display()));
        }
        Ok(())
    }

    fn unload(&mut self, path: &Path) {
        use windows::Win32::Graphics::Gdi::RemoveFontResourceW;
        use windows::core::HSTRING;
        // SAFETY: a NUL-terminated path; it undoes one AddFontResourceW of this install.
        let _ = unsafe { RemoveFontResourceW(&HSTRING::from(path.as_os_str())) };
    }

    fn announce(&mut self) {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{HWND_BROADCAST, PostMessageW, WM_FONTCHANGE};
        // Posted, not sent: a window that does not answer would otherwise hold up the install.
        // SAFETY: a broadcast without pointers.
        let _ = unsafe { PostMessageW(Some(HWND_BROADCAST), WM_FONTCHANGE, WPARAM(0), LPARAM(0)) };
    }
}

#[cfg(windows)]
fn platform() -> Result<(PathBuf, Box<dyn FontSystem>), String> {
    Ok((termio_render::user_fonts_dir().ok_or("USERPROFILE is not set")?, Box::new(WindowsFonts)))
}

#[cfg(not(windows))]
fn platform() -> Result<(PathBuf, Box<dyn FontSystem>), String> {
    Err("fonts can be installed on Windows only".into())
}

/// A server sending nothing for this long fails the install; a slow one is fine.
const STALL: Duration = Duration::from_secs(30);

fn run_install(package: &Package, progress: &mut dyn FnMut(Step), cancel: &AtomicBool) -> Result<(), String> {
    let (dir, mut system) = platform()?;
    clean_stale(&dir, process_alive);
    install(package, &Http { stall: STALL }, &dir, system.as_mut(), progress, cancel).map(|_| ())
}

/// The installs running, by catalog name, with the flag that cancels each.
static ACTIVE: Mutex<Vec<(String, Arc<AtomicBool>)>> = Mutex::new(Vec::new());

/// Installs the catalog font `name` in the background. Progress and the outcome arrive as
/// `font.install` events; once installed the fonts are read again and every terminal laid out.
pub fn start_install(name: &str) -> Result<Value, String> {
    let font = CATALOG.iter().find(|font| font.name == name).ok_or_else(|| format!("{name} is not in the font catalog"))?;
    if !CAN_INSTALL {
        return Err("fonts can be installed on Windows only".into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut active = ACTIVE.lock().unwrap_or_else(|p| p.into_inner());
        if active.iter().any(|(running, _)| running == name) {
            return Err(format!("{name} is already being installed"));
        }
        active.push((name.to_owned(), cancel.clone()));
    }
    let name = name.to_owned();
    std::thread::spawn(move || {
        let emit = |state: &str, extra: Value| {
            let mut event = json!({ "type": "font.install", "name": name, "state": state });
            if let (Some(event), Value::Object(extra)) = (event.as_object_mut(), extra) {
                event.extend(extra);
            }
            events::emit(event);
        };
        // One event per percent: a large archive would otherwise send thousands.
        let mut shown = None;
        let mut progress = |step: Step| match step {
            Step::Downloading { received, total } => {
                let percent = received * 100 / total.max(1);
                if shown != Some(percent) {
                    shown = Some(percent);
                    emit("downloading", json!({ "received": received, "total": total }));
                }
            }
            Step::Installing => emit("installing", json!({})),
        };
        let result = run_install(font.package, &mut progress, &cancel);
        match result {
            Ok(()) => {
                let db = termio_render::Fonts::system_database();
                crate::surface::fonts().lock().unwrap_or_else(|p| p.into_inner()).reload_with(db);
                crate::session::registry().relayout_all();
                emit("done", json!({}));
            }
            Err(error) if error == CANCELLED => emit("cancelled", json!({})),
            Err(error) => emit("error", json!({ "message": error })),
        }
        ACTIVE.lock().unwrap_or_else(|p| p.into_inner()).retain(|(running, _)| *running != name);
    });
    Ok(json!({}))
}

/// Stops the install of `name`, if one is running; a `cancelled` event follows.
pub fn cancel_install(name: &str) -> Result<Value, String> {
    if let Some((_, cancel)) = ACTIVE.lock().unwrap_or_else(|p| p.into_inner()).iter().find(|(running, _)| running == name) {
        cancel.store(true, Ordering::Relaxed);
    }
    Ok(json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::Write;
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::time::Instant;

    struct FakeDownloader {
        bodies: HashMap<&'static str, Vec<u8>>,
    }

    impl Downloader for FakeDownloader {
        fn fetch(&self, url: &str, _limit: u64, out: &mut dyn Write, progress: &mut dyn FnMut(u64), _cancel: &AtomicBool) -> Result<(), String> {
            let body = self.bodies.get(url).ok_or_else(|| format!("{url}: 404"))?;
            out.write_all(&body[..body.len() / 2]).unwrap();
            progress(body.len() as u64 / 2);
            out.write_all(&body[body.len() / 2..]).unwrap();
            progress(body.len() as u64);
            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeSystem {
        values: HashMap<String, String>,
        loaded: Vec<PathBuf>,
        /// The load, counted from zero, that fails.
        refuse_load: Option<usize>,
        loads: usize,
        announced: bool,
        /// Loaded files are held open as GDI holds them: nobody can delete or replace them.
        #[cfg(windows)]
        hold: bool,
        #[cfg(windows)]
        held: Vec<File>,
    }

    impl FontSystem for FakeSystem {
        fn value(&self, name: &str) -> Option<String> {
            self.values.get(name).cloned()
        }

        fn set_value(&mut self, name: &str, path: &Path) -> Result<(), String> {
            self.values.insert(name.to_owned(), path.display().to_string());
            Ok(())
        }

        fn restore_value(&mut self, name: &str, previous: Option<&str>) {
            match previous {
                Some(previous) => self.values.insert(name.to_owned(), previous.to_owned()),
                None => self.values.remove(name),
            };
        }

        fn load(&mut self, path: &Path) -> Result<(), String> {
            self.loads += 1;
            if self.refuse_load == Some(self.loads - 1) {
                return Err("Windows refused to load it".into());
            }
            #[cfg(windows)]
            if self.hold {
                self.held.push(std::os::windows::fs::OpenOptionsExt::share_mode(std::fs::OpenOptions::new().read(true), 1).open(path).unwrap());
            }
            self.loaded.push(path.to_owned());
            Ok(())
        }

        fn unload(&mut self, path: &Path) {
            let index = self.loaded.iter().position(|loaded| loaded == path).expect("only what was loaded is unloaded");
            self.loaded.remove(index);
        }

        fn announce(&mut self) {
            self.announced = true;
        }
    }

    fn listing(entries: &[(&str, &Path)]) -> HashMap<String, String> {
        entries.iter().map(|(name, path)| (name.to_string(), path.display().to_string())).collect()
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, data) in files {
            writer.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("termio-fonts-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn files_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir).map_or_else(|_| Vec::new(), |entries| entries.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect());
        names.sort();
        names
    }

    fn download(url: &'static str, body: &[u8], format: Format) -> Download {
        Download { url, sha256: Box::leak(hex(&Sha256::digest(body)).into_boxed_str()), size: body.len() as u64, format }
    }

    fn package(downloads: Vec<Download>) -> &'static Package {
        Box::leak(Box::new(Package { downloads: Box::leak(downloads.into_boxed_slice()) }))
    }

    fn not_cancelled() -> AtomicBool {
        AtomicBool::new(false)
    }

    #[test]
    fn catalog_fonts_are_offered_beside_the_installed_families_once_each() {
        let installed = ["Consolas".to_owned(), "Meslo LG M".to_owned(), "source code pro".to_owned()];
        let offered = entries(&installed, |family, weight| family == "Source Code Pro" && weight == 400, true);
        let names: Vec<&str> = offered.iter().map(|entry| entry.name.as_str()).collect();
        let mut sorted = names.clone();
        sorted.sort_by_key(|name| name.to_lowercase());
        assert_eq!(names, sorted);
        assert_eq!(names.len(), CATALOG.len() + 1, "Consolas joins the catalog; Meslo LG M and Source Code Pro are in it already");
        let entry = |name: &str| offered.iter().find(|entry| entry.name == name).unwrap();
        assert_eq!(entry("Consolas"), &Entry { name: "Consolas".into(), family: "Consolas".into(), weight: 400, installed: true, installable: false });
        assert!(entry("Meslo").installed && entry("Source Code Pro").installed);
        let medium = entry("Source Code Pro Medium");
        assert_eq!((medium.family.as_str(), medium.weight, medium.installed, medium.installable), ("Source Code Pro", 500, false, true));
        assert!(entry("Cascadia Mono").installable && entry("Inconsolata").installable);
        assert!(entries(&installed, |_, _| false, false).iter().all(|entry| !entry.installable), "nothing installs where installing is not supported");
    }

    #[test]
    fn a_medium_entry_is_installed_only_with_its_medium_face() {
        let installed = ["Fira Mono".to_owned()];
        let medium = |has: bool| entries(&installed, |family, weight| family == "Fira Mono" && (weight == 400 || has && weight == 500), true).into_iter().find(|entry| entry.name == "Fira Mono Medium").unwrap();
        assert!(!medium(false).installed && medium(false).installable);
        assert!(medium(true).installed && !medium(true).installable);
    }

    #[test]
    fn install_checks_each_download_then_writes_and_registers_its_fonts() {
        let regular = b"regular face".as_slice();
        let archive = zip_of(&[("fonts/Test-Regular.ttf", regular), ("fonts/Test-Bold.ttf", b"bold face"), ("README", b"skip")]);
        let base64 = b"aXRhbGljIGZh\nY2U=\n".to_vec();
        let mut italic = download("https://example.test/italic?format=TEXT", b"italic face", Format::Base64File("Test-Italic.ttf"));
        italic.size = base64.len() as u64;
        let package = package(vec![download("https://example.test/test.zip", &archive, Format::Zip(&[("fonts/Test-Regular.ttf", "Test-Regular.ttf"), ("fonts/Test-Bold.ttf", "Test-Bold.ttf")])), italic]);
        let downloader = FakeDownloader { bodies: HashMap::from([("https://example.test/test.zip", archive.clone()), ("https://example.test/italic?format=TEXT", base64.clone())]) };
        let dir = scratch("install");
        let mut system = FakeSystem::default();
        let mut steps = Vec::new();
        let paths = install(package, &downloader, &dir, &mut system, &mut |step| steps.push(step), &not_cancelled()).unwrap();
        assert_eq!(paths, vec![dir.join("Test-Regular.ttf"), dir.join("Test-Bold.ttf"), dir.join("Test-Italic.ttf")]);
        assert_eq!(files_in(&dir), ["Test-Bold.ttf", "Test-Italic.ttf", "Test-Regular.ttf"], "no temporary file is left");
        assert_eq!(std::fs::read(dir.join("Test-Regular.ttf")).unwrap(), regular);
        assert_eq!(std::fs::read(dir.join("Test-Italic.ttf")).unwrap(), b"italic face");
        assert_eq!(system.values, listing(&[("Test-Regular (TrueType)", &paths[0]), ("Test-Bold (TrueType)", &paths[1]), ("Test-Italic (TrueType)", &paths[2])]));
        assert_eq!(system.loaded, paths);
        assert!(system.announced);
        let total = (archive.len() + base64.len()) as u64;
        let received: Vec<u64> = steps.iter().filter_map(|step| match step { Step::Downloading { received, total: of } => (*of == total).then_some(*received), Step::Installing => None }).collect();
        assert_eq!(received.last(), Some(&total), "progress runs over the whole package");
        assert!(received.windows(2).all(|pair| pair[0] <= pair[1]), "and never goes back: {received:?}");
        assert_eq!(steps.last(), Some(&Step::Installing));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_download_that_fails_its_checksum_installs_nothing() {
        let good = zip_of(&[("A.ttf", b"a")]);
        let package = package(vec![download("https://example.test/a.zip", &good, Format::Zip(&[("A.ttf", "A.ttf")])), download("https://example.test/b.ttf", b"the real b", Format::File("B.ttf"))]);
        let downloader = FakeDownloader { bodies: HashMap::from([("https://example.test/a.zip", good), ("https://example.test/b.ttf", b"tampered b".to_vec())]) };
        let dir = scratch("tampered");
        let mut system = FakeSystem::default();
        let error = install(package, &downloader, &dir, &mut system, &mut |_| {}, &not_cancelled()).unwrap_err();
        assert!(error.contains("https://example.test/b.ttf") && error.contains("SHA-256"), "{error}");
        assert!(system.values.is_empty() && system.loaded.is_empty());
        assert!(files_in(&dir).is_empty(), "nothing was left: {:?}", files_in(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn installing_beside_a_font_in_use_keeps_the_identical_file_and_adds_the_rest() {
        // A real face, so fontdb maps it as the renderer does: Windows refuses to overwrite a
        // mapped file (os error 1224).
        let mut system_fonts = fontdb::Database::new();
        system_fonts.load_system_fonts();
        let face = system_fonts.faces().find(|face| face.monospaced).expect("this system has a monospace font").id;
        let regular = system_fonts.with_face_data(face, |data, _| data.to_vec()).unwrap();
        let dir = scratch("in-use");
        let first = package(vec![download("https://example.test/in-use/regular.ttf", &regular, Format::File("Test-Regular.ttf"))]);
        let mut bodies = HashMap::from([("https://example.test/in-use/regular.ttf", regular.clone())]);
        install(first, &FakeDownloader { bodies: bodies.clone() }, &dir, &mut FakeSystem::default(), &mut |_| {}, &not_cancelled()).unwrap();

        let mut mapped = fontdb::Database::new();
        mapped.load_font_file(dir.join("Test-Regular.ttf")).unwrap();
        let id = mapped.faces().next().unwrap().id;
        // SAFETY: the test does not change the file while it is mapped; that is what it checks.
        let in_use = unsafe { mapped.make_shared_face_data(id) }.unwrap();
        // GDI holds the fonts it loaded without letting anyone rename or delete them.
        #[cfg(windows)]
        let held = std::os::windows::fs::OpenOptionsExt::share_mode(std::fs::OpenOptions::new().read(true), 1).open(dir.join("Test-Regular.ttf")).unwrap();

        bodies.insert("https://example.test/in-use/medium.ttf", b"medium face".to_vec());
        let second = package(vec![
            download("https://example.test/in-use/regular2.ttf", &regular, Format::File("Test-Regular.ttf")),
            download("https://example.test/in-use/medium.ttf", b"medium face", Format::File("Test-Medium.ttf")),
        ]);
        bodies.insert("https://example.test/in-use/regular2.ttf", regular.clone());
        let mut system = FakeSystem::default();
        install(second, &FakeDownloader { bodies }, &dir, &mut system, &mut |_| {}, &not_cancelled()).unwrap();
        assert_eq!(files_in(&dir), ["Test-Medium.ttf", "Test-Regular.ttf"]);
        assert_eq!(system.values.len(), 2, "both are registered");
        #[cfg(windows)]
        drop(held);
        drop(in_use);
        drop(mapped);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_failure_while_putting_fonts_in_place_restores_what_was_there() {
        let dir = scratch("rollback");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Test-Regular.ttf"), b"older regular").unwrap();
        let archive = zip_of(&[("Test-Regular.ttf", b"new regular"), ("Test-Bold.ttf", b"new bold")]);
        let package = package(vec![download("https://example.test/rollback.zip", &archive, Format::Zip(&[("Test-Regular.ttf", "Test-Regular.ttf"), ("Test-Bold.ttf", "Test-Bold.ttf")]))]);
        let downloader = FakeDownloader { bodies: HashMap::from([("https://example.test/rollback.zip", archive)]) };
        let mut system = FakeSystem { refuse_load: Some(1), ..FakeSystem::default() };
        let error = install(package, &downloader, &dir, &mut system, &mut |_| {}, &not_cancelled()).unwrap_err();
        assert!(error.contains("refused"), "{error}");
        assert_eq!(files_in(&dir), ["Test-Regular.ttf"], "the bold face and every temporary file are gone");
        assert_eq!(std::fs::read(dir.join("Test-Regular.ttf")).unwrap(), b"older regular");
        assert!(system.values.is_empty() && system.loaded.is_empty());
        assert!(!system.announced);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_rollback_puts_back_names_that_listed_other_files_and_leaves_what_was_installed_before() {
        let dir = scratch("listed");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Test-Bold.ttf"), b"bold face").unwrap();
        let archive = zip_of(&[("Test-Regular.ttf", b"regular face"), ("Test-Bold.ttf", b"bold face"), ("Test-Italic.ttf", b"italic face")]);
        let package = package(vec![download(
            "https://example.test/listed.zip",
            &archive,
            Format::Zip(&[("Test-Regular.ttf", "Test-Regular.ttf"), ("Test-Bold.ttf", "Test-Bold.ttf"), ("Test-Italic.ttf", "Test-Italic.ttf")]),
        )]);
        let downloader = FakeDownloader { bodies: HashMap::from([("https://example.test/listed.zip", archive)]) };
        let before = listing(&[("Test-Regular (TrueType)", Path::new(r"C:\Fonts\older-regular.ttf")), ("Test-Bold (TrueType)", &dir.join("Test-Bold.ttf"))]);
        // The bold face is installed already, so the italic one is the second load.
        let mut system = FakeSystem { values: before.clone(), refuse_load: Some(1), ..FakeSystem::default() };
        install(package, &downloader, &dir, &mut system, &mut |_| {}, &not_cancelled()).unwrap_err();
        assert_eq!(system.values, before, "the regular name lists its older file again and the bold one was never touched");
        assert!(system.loaded.is_empty());
        assert_eq!(files_in(&dir), ["Test-Bold.ttf"]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_font_that_cannot_go_back_stays_in_its_backup_until_the_new_one_is_free() {
        let dir = scratch("kept");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Test-Regular.ttf"), b"older regular").unwrap();
        let archive = zip_of(&[("Test-Regular.ttf", b"new regular"), ("Test-Bold.ttf", b"new bold")]);
        let package = package(vec![download("https://example.test/kept.zip", &archive, Format::Zip(&[("Test-Regular.ttf", "Test-Regular.ttf"), ("Test-Bold.ttf", "Test-Bold.ttf")]))]);
        let downloader = FakeDownloader { bodies: HashMap::from([("https://example.test/kept.zip", archive)]) };
        let mut system = FakeSystem { refuse_load: Some(1), hold: true, ..FakeSystem::default() };
        install(package, &downloader, &dir, &mut system, &mut |_| {}, &not_cancelled()).unwrap_err();
        let backups: Vec<String> = files_in(&dir).into_iter().filter(|name| name.ends_with(BACKUP_SUFFIX)).collect();
        assert_eq!(backups.len(), 1, "{:?}", files_in(&dir));
        assert_eq!(std::fs::read(dir.join(&backups[0])).unwrap(), b"older regular");
        drop(system);
        clean_stale(&dir, |_| false);
        assert_eq!(files_in(&dir), ["Test-Regular.ttf"]);
        assert_eq!(std::fs::read(dir.join("Test-Regular.ttf")).unwrap(), b"older regular", "the next clean-up puts it back");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_replaced_font_left_by_a_finished_install_is_deleted_never_put_back() {
        let dir = scratch("old");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("Test-Regular.ttf"), "newly installed regular").unwrap();
        std::fs::write(dir.join(format!(".Test-Regular.ttf.4000000-0{OLD_SUFFIX}")), "older regular").unwrap();
        clean_stale(&dir, |_| false);
        assert_eq!(files_in(&dir), ["Test-Regular.ttf"]);
        assert_eq!(std::fs::read(dir.join("Test-Regular.ttf")).unwrap(), b"newly installed regular", "the upgrade stays");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn stale_files_of_ended_installs_are_cleared_and_moved_fonts_put_back() {
        let dir = scratch("stale");
        std::fs::create_dir_all(&dir).unwrap();
        let own = std::process::id();
        let live = format!(".Live.ttf.{own}-4{TEMP_SUFFIX}");
        for (name, data) in [
            (format!(".download.4000000-0{TEMP_SUFFIX}"), "body"),
            (format!(".Test-Bold.ttf.4000000-1{TEMP_SUFFIX}"), "staged"),
            (format!(".Test-Regular.ttf.4000000-2{BACKUP_SUFFIX}"), "older regular"),
            ("Test-Regular.ttf".into(), "half-installed regular"),
            (format!(".Test-Italic.ttf.4000000-3{BACKUP_SUFFIX}"), "older italic"),
            (live.clone(), "another install of this process"),
            (".notes.txt".into(), "not Termio's"),
            ("Other.ttf".into(), "not Termio's"),
        ] {
            std::fs::write(dir.join(name), data).unwrap();
        }
        clean_stale(&dir, |pid| pid == own);
        assert_eq!(files_in(&dir), [live.as_str(), ".notes.txt", "Other.ttf", "Test-Italic.ttf", "Test-Regular.ttf"]);
        assert_eq!(std::fs::read(dir.join("Test-Regular.ttf")).unwrap(), b"older regular");
        assert_eq!(std::fs::read(dir.join("Test-Italic.ttf")).unwrap(), b"older italic");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_process_counts_as_alive_until_it_ends() {
        assert!(process_alive(std::process::id()));
        let mut child = std::process::Command::new(std::env::current_exe().unwrap()).arg("--list").stdout(std::process::Stdio::null()).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(!process_alive(pid));
    }

    #[test]
    fn a_package_already_in_place_downloads_nothing() {
        let dir = scratch("in-place");
        let archive = zip_of(&[("Code-Regular.ttf", b"code"), ("Mono-Regular.ttf", b"mono")]);
        let package = package(vec![download("https://example.test/shared.zip", &archive, Format::Zip(&[("Code-Regular.ttf", "Code-Regular.ttf"), ("Mono-Regular.ttf", "Mono-Regular.ttf")]))]);
        let mut system = FakeSystem::default();
        let first = install(package, &FakeDownloader { bodies: HashMap::from([("https://example.test/shared.zip", archive)]) }, &dir, &mut system, &mut |_| {}, &not_cancelled()).unwrap();
        // This downloader has nothing to give: fetching from it fails.
        let again = install(package, &FakeDownloader { bodies: HashMap::new() }, &dir, &mut system, &mut |_| {}, &not_cancelled()).unwrap();
        assert_eq!(again, first);
        assert_eq!(system.loads, 2, "nothing was loaded twice");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_cancelled_install_puts_nothing_in_place() {
        let dir = scratch("cancel");
        let package = package(vec![download("https://example.test/one.ttf", b"one", Format::File("One.ttf")), download("https://example.test/two.ttf", b"two", Format::File("Two.ttf"))]);
        let downloader = FakeDownloader { bodies: HashMap::from([("https://example.test/one.ttf", b"one".to_vec()), ("https://example.test/two.ttf", b"two".to_vec())]) };
        let cancel = not_cancelled();
        let mut system = FakeSystem::default();
        let error = install(package, &downloader, &dir, &mut system, &mut |_| cancel.store(true, Ordering::Relaxed), &cancel).unwrap_err();
        assert_eq!(error, CANCELLED);
        assert!(system.values.is_empty());
        assert!(files_in(&dir).is_empty(), "{:?}", files_in(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Signals when a fetch starts, then waits to be let go.
    struct GatedDownloader {
        entered: Sender<()>,
        release: Mutex<Receiver<()>>,
    }

    impl Downloader for GatedDownloader {
        fn fetch(&self, _url: &str, _limit: u64, out: &mut dyn Write, _progress: &mut dyn FnMut(u64), _cancel: &AtomicBool) -> Result<(), String> {
            self.entered.send(()).unwrap();
            self.release.lock().unwrap().recv().unwrap();
            out.write_all(b"face").map_err(|error| error.to_string())
        }
    }

    #[test]
    fn two_installs_of_one_package_run_one_at_a_time() {
        let package = package(vec![download("https://example.test/serial.ttf", b"face", Format::File("Serial.ttf"))]);
        let (entered, entries) = channel();
        let (release, gate) = channel();
        let downloader = GatedDownloader { entered, release: Mutex::new(gate) };
        let dir = scratch("serial");
        std::thread::scope(|scope| {
            let run = || install(package, &downloader, &dir, &mut FakeSystem::default(), &mut |_| {}, &not_cancelled());
            let first = scope.spawn(run);
            entries.recv_timeout(Duration::from_secs(5)).expect("the first install starts");
            let second = scope.spawn(run);
            assert!(entries.recv_timeout(Duration::from_millis(300)).is_err(), "the second waits for the first");
            release.send(()).unwrap();
            entries.recv_timeout(Duration::from_secs(5)).expect("the second starts once the first is done");
            release.send(()).unwrap();
            assert!(first.join().unwrap().is_ok() && second.join().unwrap().is_ok());
        });
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_cancel_ends_the_wait_for_the_install_ahead() {
        let package = package(vec![download("https://example.test/queued.ttf", b"face", Format::File("Queued.ttf"))]);
        let (entered, entries) = channel();
        let (release, gate) = channel();
        let downloader = GatedDownloader { entered, release: Mutex::new(gate) };
        let dir = scratch("queued");
        let cancelled = AtomicBool::new(true);
        std::thread::scope(|scope| {
            let first = scope.spawn(|| install(package, &downloader, &dir, &mut FakeSystem::default(), &mut |_| {}, &not_cancelled()));
            entries.recv_timeout(Duration::from_secs(5)).expect("the first install starts");
            let (result, outcome) = channel();
            let (downloader, dir, cancelled) = (&downloader, &dir, &cancelled);
            scope.spawn(move || result.send(install(package, downloader, dir, &mut FakeSystem::default(), &mut |_| {}, cancelled)).unwrap());
            let queued = outcome.recv_timeout(Duration::from_secs(5));
            release.send(()).unwrap();
            assert_eq!(queued, Ok(Err(CANCELLED.to_owned())), "the queued install stops waiting");
            assert!(first.join().unwrap().is_ok());
        });
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A server that sends the headers and the first bytes of a body, then nothing.
    fn stalling_server() -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut byte = [0];
            while !request.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap() == 1 {
                request.push(byte[0]);
            }
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n0123456789").unwrap();
            // Holds the connection open until the client lets go.
            let _ = stream.read(&mut [0; 16]);
        });
        format!("http://{address}/font.zip")
    }

    #[test]
    fn a_download_that_stops_sending_fails_instead_of_hanging() {
        let url = stalling_server();
        let started = Instant::now();
        let mut received = 0;
        let error = Http { stall: Duration::from_millis(300) }.fetch(&url, 1000, &mut Vec::new(), &mut |bytes| received = bytes, &not_cancelled()).unwrap_err();
        assert_eq!(received, 10);
        assert!(error.starts_with(&url) && error != CANCELLED, "{error}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn cancelling_a_stalled_download_returns_at_once() {
        let url = stalling_server();
        let cancel = not_cancelled();
        let started = Instant::now();
        let error = Http { stall: Duration::from_secs(60) }.fetch(&url, 1000, &mut Vec::new(), &mut |_| cancel.store(true, Ordering::Relaxed), &cancel).unwrap_err();
        assert_eq!(error, CANCELLED);
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
    }

    #[test]
    #[ignore = "downloads every catalog package (over 170 MB) from upstream"]
    fn every_catalog_package_downloads_matches_its_pin_and_holds_its_files() {
        let mut seen = Vec::new();
        for font in CATALOG {
            if seen.contains(&font.package.downloads[0].url) {
                continue;
            }
            seen.push(font.package.downloads[0].url);
            let dir = scratch("live");
            let paths = install(font.package, &Http { stall: STALL }, &dir, &mut FakeSystem::default(), &mut |_| {}, &not_cancelled()).unwrap();
            assert!(paths.iter().all(|path| std::fs::metadata(path).is_ok_and(|meta| meta.len() > 10_000)), "{paths:?}");
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }
}
