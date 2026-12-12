//! The vault as the UI sees it: locking, records with their secrets held back, keys, known
//! hosts, sync with R2, and the SSH sessions built from host records.
//!
//! Secrets (host passwords, private keys, key passphrases, the R2 secret) never leave the core.
//! Listing replaces them with `has<Field>` flags; saving a record without a secret field keeps
//! the stored one, so the UI can edit a host without ever seeing its password.

use crate::events;
use crate::session::registry;
use crate::terminal::TerminalSession;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use termio_sync::{R2Config, R2Store};
use termio_transport::agent::AgentShell;
use termio_transport::monitor::Monitor;
use termio_transport::ssh::{Auth, ChmodScope, Forward, HostKey, RemoteEntry, SearchQuery, Sftp, SshShell, Target, Verifier, runtime};
use termio_vault::{Record, Vault};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

/// Fields that stay in the core, per record kind.
fn secret_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "host" => &["password", "keyPassphrase"],
        "key" => &["private", "passphrase"],
        "settings" => &["secretKey"],
        _ => &[],
    }
}

static VAULT: Mutex<Option<Vault>> = Mutex::new(None);
static PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static SYNCING: AtomicBool = AtomicBool::new(false);

fn vault() -> MutexGuard<'static, Option<Vault>> {
    VAULT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn default_path() -> PathBuf {
    if let Ok(path) = std::env::var("TERMIO_VAULT") {
        return PathBuf::from(path);
    }
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("XDG_DATA_HOME").map(PathBuf::from))
        .or_else(|_| std::env::var("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("Termio").join("vault.termio")
}

fn path() -> PathBuf {
    PATH.lock().unwrap_or_else(|p| p.into_inner()).clone().unwrap_or_else(default_path)
}

fn with_vault<R>(action: impl FnOnce(&mut Vault) -> Result<R, String>) -> Result<R, String> {
    let mut guard = vault();
    let vault = guard.as_mut().ok_or("the vault is locked")?;
    action(vault)
}

fn text<'a>(request: &'a Value, field: &str) -> Result<&'a str, String> {
    request[field].as_str().filter(|value| !value.is_empty()).ok_or_else(|| format!("missing {field}"))
}

/// A record as the UI may see it.
fn public(record: &Record) -> Value {
    let mut data = record.data.as_object().cloned().unwrap_or_default();
    for field in secret_fields(&record.kind) {
        let present = data.remove(*field).is_some_and(|value| value.as_str().is_none_or(|text| !text.is_empty()));
        let mut flag = String::from("has");
        flag.push_str(&field[..1].to_uppercase());
        flag.push_str(&field[1..]);
        data.insert(flag, json!(present));
    }
    json!({ "id": record.id, "kind": record.kind, "data": data, "updated": record.stamp.ms })
}

fn put(vault: &mut Vault, kind: &str, id: Option<&str>, data: Value) -> Result<Record, String> {
    let mut data: Map<String, Value> = match data {
        Value::Object(map) => map,
        _ => return Err("record data must be an object".into()),
    };
    // Flags the UI got back are not data.
    data.retain(|key, _| !(key.starts_with("has") && key.chars().nth(3).is_some_and(char::is_uppercase)));
    // When this device last connected is kept on it (`device_file`); the stamp older versions show
    // stays as they saved it.
    let device_only: &[&str] = if kind == "host" { &["lastConnected"] } else { &[] };
    for field in device_only {
        data.remove(*field);
    }
    if let Some(existing) = id.and_then(|id| vault.get(id)) {
        for field in secret_fields(kind).iter().chain(device_only) {
            if !data.contains_key(*field) && let Some(kept) = existing.data.get(*field) {
                data.insert((*field).to_owned(), kept.clone());
            }
        }
    }
    vault.put(kind, id, Value::Object(data)).map_err(|error| error.to_string())
}

/// The buckets a vault syncs with, each in a settings record of its own: Cloudflare R2 in `sync`
/// (its id from before there was a choice) and AWS S3 in `sync.s3`. The records sync like any
/// other, so a bucket added on one device is used by all of them, and each bucket keeps the same
/// vault: a backup of the other.
const TARGETS: [(&str, &str); 2] = [("r2", "sync"), ("s3", "sync.s3")];

fn target_id(config: &R2Config) -> &'static str {
    if config.is_aws() { "sync.s3" } else { "sync" }
}

fn sync_config(vault: &Vault, id: &str) -> Option<R2Config> {
    let settings = &vault.get(id)?.data;
    let field = |name: &str| settings[name].as_str().map(str::to_owned).filter(|value| !value.is_empty());
    let region = field("region");
    let endpoint = field("endpoint");
    let account = field("account").unwrap_or_default();
    // R2 finds the bucket through the account; S3 through the region.
    if account.is_empty() && region.is_none() && endpoint.is_none() {
        return None;
    }
    Some(R2Config {
        account,
        bucket: field("bucket")?,
        access_key: field("accessKey")?,
        secret_key: field("secretKey")?,
        endpoint,
        region,
        name: field("name").unwrap_or_else(|| "termio".into()),
    })
}

fn sync_configs(vault: &Vault) -> Vec<R2Config> {
    TARGETS.iter().filter_map(|(_, id)| sync_config(vault, id)).collect()
}

/// A bucket from the UI: `provider` "s3" (AWS, region detected when not given) or "r2" (the default).
/// A blank secret keeps the one already saved for that provider.
fn r2_from(request: &Value) -> Result<R2Config, String> {
    let aws = request["provider"].as_str() == Some("s3");
    let bucket = text(request, "bucket")?.trim().to_owned();
    let region = if aws {
        Some(match request["region"].as_str().map(str::trim).filter(|value| !value.is_empty()) {
            Some(region) => region.to_owned(),
            None => termio_sync::detect_region(&bucket)?,
        })
    } else {
        None
    };
    let secret_key = match request["secretKey"].as_str().filter(|value| !value.is_empty()) {
        Some(secret) => secret.to_owned(),
        None => vault()
            .as_ref()
            .and_then(|vault| sync_config(vault, if aws { "sync.s3" } else { "sync" }))
            .map(|saved| saved.secret_key)
            .ok_or("missing secretKey")?,
    };
    Ok(R2Config {
        account: if aws { String::new() } else { text(request, "account")?.to_owned() },
        bucket,
        access_key: text(request, "accessKey")?.to_owned(),
        secret_key,
        endpoint: request["endpoint"].as_str().filter(|value| !value.is_empty()).map(str::to_owned),
        region,
        name: request["name"].as_str().map(str::trim).filter(|value| !value.is_empty()).unwrap_or("termio").to_owned(),
    })
}

/// Syncs the vault with every bucket (termio_sync::sync_all); errors come back named by provider.
fn sync_all(configs: &[R2Config]) -> (termio_sync::Report, Vec<String>) {
    let mut errors = Vec::new();
    let mut stores = Vec::new();
    for config in configs {
        match R2Store::new(config) {
            Ok(store) => stores.push((config.provider(), store)),
            Err(error) => errors.push(format!("{}: {error}", config.provider())),
        }
    }
    let refs: Vec<&dyn termio_sync::Store> = stores.iter().map(|(_, store)| store as &dyn termio_sync::Store).collect();
    let (total, results) = termio_sync::sync_all(&mut Shared, &refs);
    for ((provider, _), result) in stores.iter().zip(results) {
        if let Err(error) = result {
            errors.push(format!("{provider}: {error}"));
        }
    }
    (total, errors)
}

/// The shared vault as a sync reaches it: locked for each merge and save, never across a bucket
/// round trip, so the UI's calls do not wait on the network.
struct Shared;

impl termio_sync::Access for Shared {
    fn with(&mut self, step: &mut dyn FnMut(&mut Vault) -> Result<(), termio_sync::SyncError>) -> Result<(), termio_sync::SyncError> {
        step(vault().as_mut().ok_or(termio_sync::SyncError::Locked)?)
    }
}

/// Set by every request for a sync; a running sync goes once more when it finds it set.
static AGAIN: AtomicBool = AtomicBool::new(false);

/// Runs a sync on a thread of its own; the result arrives as a `sync` event. A change made while
/// one runs may be missing from its upload, so that sync runs again instead of starting another.
fn sync_in_background() {
    if vault().as_ref().is_none_or(|vault| sync_configs(vault).is_empty()) {
        return;
    }
    AGAIN.store(true, Ordering::Release);
    if SYNCING.swap(true, Ordering::AcqRel) {
        return;
    }
    std::thread::spawn(|| loop {
        AGAIN.store(false, Ordering::Release);
        events::emit(json!({ "type": "sync", "state": "running" }));
        let configs = vault().as_ref().map(sync_configs).unwrap_or_default();
        let (report, errors) = sync_all(&configs);
        if report.pulled > 0 {
            events::emit(json!({ "type": "records.changed" }));
        }
        if errors.is_empty() {
            events::emit(json!({ "type": "sync", "state": "done", "pulled": report.pulled, "pushed": report.pushed }));
        } else {
            events::emit(json!({ "type": "sync", "state": "error", "message": errors.join("; ") }));
        }
        SYNCING.store(false, Ordering::Release);
        // A request that came in after the flag was cleared above either starts its own thread or
        // left AGAIN set for this one; never both, never neither.
        if !AGAIN.load(Ordering::Acquire) || SYNCING.swap(true, Ordering::AcqRel) {
            break;
        }
    });
}

/// Host keys the UI is being asked about, by request id.
struct Pending {
    answer: oneshot::Sender<bool>,
    key: HostKey,
}

static PENDING: Mutex<Option<HashMap<u64, Pending>>> = Mutex::new(None);
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

fn known_host_id(host: &str, port: u16) -> String {
    format!("known:{host}:{port}")
}

struct VaultVerifier {
    session: u32,
}

impl Verifier for VaultVerifier {
    fn verify(&self, key: HostKey, answer: oneshot::Sender<bool>) {
        let known = vault().as_ref().and_then(|vault| vault.get(&known_host_id(&key.host, key.port)).map(|record| record.data.clone()));
        let changed = match known {
            Some(data) if data["key"].as_str() == Some(key.openssh.as_str()) => {
                let _ = answer.send(true);
                return;
            }
            Some(data) => Some(data["fingerprint"].as_str().unwrap_or_default().to_owned()),
            None => None,
        };
        let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
        events::emit(json!({
            "type": "hostkey",
            "session": self.session,
            "request": request,
            "host": key.host,
            "port": key.port,
            "algorithm": key.algorithm,
            "fingerprint": key.fingerprint,
            "previous": changed,
        }));
        PENDING.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new).insert(request, Pending { answer, key });
    }
}

fn target_from(vault: &Vault, id: &str, depth: usize) -> Result<Target, String> {
    if depth > 4 {
        return Err("jump hosts form a loop".into());
    }
    let host = vault.get(id).filter(|record| record.kind == "host").ok_or("that host no longer exists")?;
    let data = &host.data;
    let address = data["address"].as_str().filter(|value| !value.is_empty()).ok_or("the host has no address")?;
    let mut auth = Vec::new();
    if let Some(key_id) = data["key"].as_str().filter(|value| !value.is_empty()) {
        let key = vault.get(key_id).ok_or("the host's key was deleted")?;
        let private = key.data["private"].as_str().ok_or("the key record has no private key")?;
        let passphrase = key.data["passphrase"].as_str().filter(|value| !value.is_empty()).map(|value| Zeroizing::new(value.to_owned()));
        auth.push(Auth::Key { private: Zeroizing::new(private.to_owned()), passphrase });
    }
    if let Some(password) = data["password"].as_str().filter(|value| !value.is_empty()) {
        auth.push(Auth::Password(Zeroizing::new(password.to_owned())));
    }
    if data["useAgent"].as_bool() == Some(true) {
        auth.push(Auth::Agent);
    }
    let jump = match data["jump"].as_str().filter(|value| !value.is_empty()) {
        Some(jump) => Some(Box::new(target_from(vault, jump, depth + 1)?)),
        None => None,
    };
    let port = |value: &Value| value.as_u64().filter(|port| *port > 0 && *port <= 65535).map(|port| port as u16);
    let forwards = data["forwards"]
        .as_array()
        .map(|rules| {
            rules
                .iter()
                .filter_map(|rule| {
                    Some(Forward {
                        local_port: port(&rule["local"])?,
                        remote_host: rule["host"].as_str().filter(|host| !host.is_empty()).unwrap_or("127.0.0.1").to_owned(),
                        remote_port: port(&rule["port"])?,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let default = Monitor::default();
    let monitor = match vault.get("monitor").filter(|record| record.kind == "settings") {
        _ if depth > 0 => Monitor { enabled: false, ..default },
        Some(settings) => Monitor::new(settings.data["enabled"].as_bool().unwrap_or(default.enabled), settings.data["interval"].as_f64().unwrap_or(default.interval.as_secs_f64())),
        None => default,
    };
    Ok(Target {
        host: address.to_owned(),
        port: port(&data["port"]).unwrap_or(22),
        user: data["user"].as_str().filter(|value| !value.is_empty()).unwrap_or("root").to_owned(),
        auth,
        jump,
        forwards,
        monitor,
    })
}

/// Control requests about the vault, records, sync and SSH. `None` when `op` is not one of them.
pub fn call(operation: &str, request: &Value) -> Option<Result<Value, String>> {
    Some(match operation {
        "vault.status" => {
            let unlocked = vault().is_some();
            let configured = vault().as_ref().is_some_and(|vault| !sync_configs(vault).is_empty());
            Ok(json!({ "exists": Vault::exists(&path()), "unlocked": unlocked, "path": path(), "syncConfigured": configured }))
        }
        "vault.create" => text(request, "password").and_then(|password| {
            if password.chars().count() < 8 {
                return Err("use at least 8 characters".into());
            }
            let created = Vault::create(&path(), password).map_err(|error| error.to_string())?;
            *vault() = Some(created);
            Ok(json!({}))
        }),
        "vault.unlock" => text(request, "password").and_then(|password| {
            let opened = Vault::open(&path(), password).map_err(|error| error.to_string())?;
            *vault() = Some(opened);
            sync_in_background();
            Ok(json!({}))
        }),
        "vault.lock" => {
            *vault() = None;
            Ok(json!({}))
        }
        "vault.password" => text(request, "password").and_then(|password| {
            if password.chars().count() < 8 {
                return Err("use at least 8 characters".into());
            }
            let config = with_vault(|vault| {
                vault.change_password(password).map_err(|error| error.to_string())?;
                Ok(sync_configs(vault))
            })?;
            for config in config {
                let store = R2Store::new(&config)?;
                termio_sync::publish_envelope(&mut Shared, &store).map_err(|error| format!("{}: {error}", config.provider()))?;
            }
            Ok(json!({}))
        }),
        // A new device: the vault comes from the bucket.
        "vault.join" => (|| {
            let password = text(request, "password")?;
            let config = r2_from(request)?;
            let store = R2Store::new(&config)?;
            let envelope = termio_sync::fetch_envelope(&store).map_err(|error| error.to_string())?;
            let mut joined = Vault::join(&path(), envelope, password).map_err(|error| error.to_string())?;
            let report = termio_sync::sync(&mut joined, &store).map_err(|error| error.to_string())?;
            put(&mut joined, "settings", Some(target_id(&config)), sync_settings(&config))?;
            *vault() = Some(joined);
            // The vault may name other buckets (a backup): bring them up to date too.
            sync_in_background();
            Ok(json!({ "pulled": report.pulled }))
        })(),
        "records.list" => with_vault(|vault| {
            let kind = text(request, "kind")?;
            Ok(json!({ "records": vault.list(kind).into_iter().map(public).collect::<Vec<_>>() }))
        }),
        "records.put" => with_vault(|vault| {
            let kind = text(request, "kind")?;
            if kind == "settings" && TARGETS.iter().any(|(_, id)| request["id"].as_str() == Some(id)) {
                return Err("use sync.configure".into());
            }
            let mut data = request["data"].clone();
            // A duplicate keeps the original's secrets, which the UI never sees.
            if request["id"].is_null()
                && let Some(source) = request["secretsFrom"].as_str().and_then(|id| vault.get(id)).filter(|source| source.kind == kind)
                && let Some(map) = data.as_object_mut()
            {
                for field in secret_fields(kind) {
                    if !map.contains_key(*field) && let Some(kept) = source.data.get(*field) {
                        map.insert((*field).to_owned(), kept.clone());
                    }
                }
            }
            let record = put(vault, kind, request["id"].as_str(), data)?;
            Ok(public(&record))
        })
        .inspect(|_| sync_in_background()),
        "records.remove" => with_vault(|vault| vault.remove(text(request, "id")?).map_err(|error| error.to_string()).map(|_| json!({})))
            .inspect(|_| sync_in_background()),
        "device.load" => with_vault(|vault| {
            let file = device_file();
            migrate_device(vault, &file)?;
            Ok(json!({ "state": load_device(vault, &file)? }))
        }),
        "device.save" => with_vault(|vault| {
            // The UI thread's last save (the app closing, the vault locking) and the worker's may
            // cross: the vault lock orders them, and an older one landing late is dropped.
            let seq = request["seq"].as_u64().unwrap_or(0);
            if seq >= DEVICE_SEQ.load(Ordering::Acquire) {
                save_device(vault, &device_file(), &request["state"])?;
                DEVICE_SEQ.store(seq, Ordering::Release);
            }
            Ok(json!({}))
        }),
        "keys.generate" => with_vault(|vault| {
            let name = text(request, "name")?;
            let (private, info) = termio_transport::keys::generate_ed25519(&format!("{name} (Termio)"))?;
            let data = json!({ "name": name, "algorithm": info.algorithm, "public": info.public, "fingerprint": info.fingerprint, "private": private.as_str() });
            Ok(public(&put(vault, "key", None, data)?))
        })
        .inspect(|_| sync_in_background()),
        "keys.import" => with_vault(|vault| {
            let name = text(request, "name")?;
            let private = text(request, "private")?;
            let passphrase = request["passphrase"].as_str().filter(|value| !value.is_empty());
            let info = termio_transport::keys::inspect(private, passphrase)?;
            if info.encrypted && passphrase.is_none() {
                return Err("this key is encrypted: enter its passphrase".into());
            }
            let mut data = json!({ "name": name, "algorithm": info.algorithm, "public": info.public, "fingerprint": info.fingerprint, "private": private });
            if let Some(passphrase) = passphrase {
                data["passphrase"] = json!(passphrase);
            }
            Ok(public(&put(vault, "key", None, data)?))
        })
        .inspect(|_| sync_in_background()),
        "sync.configure" => (|| {
            let config = r2_from(request)?;
            // Check the credentials and claim the bucket before saving them.
            let store = R2Store::new(&config)?;
            let report = termio_sync::sync(&mut Shared, &store).map_err(|error| error.to_string())?;
            with_vault(|vault| put(vault, "settings", Some(target_id(&config)), sync_settings(&config)))?;
            // The new bucket's settings, and what it held, go to the other buckets.
            sync_in_background();
            Ok(json!({ "pulled": report.pulled, "pushed": report.pushed }))
        })(),
        "cloudflare.connect" => text(request, "token").and_then(|token| {
            let cloudflare = termio_sync::cloudflare::Cloudflare::new(token);
            let access_key = cloudflare.verify()?;
            let accounts = cloudflare.accounts()?;
            if accounts.is_empty() {
                return Err("this token reaches no account: give it Account Settings Read".into());
            }
            Ok(json!({ "accessKey": access_key, "secretKey": termio_sync::cloudflare::secret_key(token), "accounts": accounts }))
        }),
        "cloudflare.buckets" => (|| {
            let cloudflare = termio_sync::cloudflare::Cloudflare::new(text(request, "token")?);
            Ok(json!({ "buckets": cloudflare.buckets(text(request, "account")?)? }))
        })(),
        "cloudflare.createBucket" => (|| {
            let cloudflare = termio_sync::cloudflare::Cloudflare::new(text(request, "token")?);
            cloudflare.create_bucket(text(request, "account")?, text(request, "name")?).map(|_| json!({}))
        })(),
        "terminal.fonts" => Ok(json!({ "fonts": crate::fontcatalog::list() })),
        "terminal.installFont" => text(request, "name").and_then(crate::fontcatalog::start_install),
        "terminal.cancelFontInstall" => text(request, "name").and_then(crate::fontcatalog::cancel_install),
        "terminal.appearance" => {
            let family = request["fontFamily"].as_str().map(str::trim).filter(|family| !family.is_empty());
            let weight = request["fontWeight"].as_u64().map_or(400, |weight| weight.clamp(100, 900) as u16);
            crate::surface::fonts().lock().unwrap_or_else(|p| p.into_inner()).set_family(family, weight);
            if let Some(size) = request["fontSize"].as_f64() {
                crate::terminal::set_font_size(size as f32);
            }
            crate::terminal::set_prefs(crate::terminal::Prefs {
                theme: crate::terminal::named_theme(request["theme"].as_str().unwrap_or("termio")),
                cursor: match request["cursor"].as_str() {
                    Some("beam") => Some(termio_vt::CursorShape::Beam),
                    Some("underline") => Some(termio_vt::CursorShape::Underline),
                    _ => None,
                },
                padding: request["padding"].as_f64().unwrap_or(6.0).clamp(0.0, 32.0) as f32,
                clipboard: crate::terminal::ClipboardKeys {
                    right_button: request["rightButtonClipboard"].as_bool().unwrap_or(true),
                    ctrl: request["ctrlClipboard"].as_bool().unwrap_or(true),
                },
            });
            registry().relayout_all();
            Ok(json!({}))
        }
        "sync.vaults" => (|| {
            // The vaults in a bucket, by name, for the picker.
            use termio_sync::Store;
            let store = R2Store::new(&r2_from(request)?)?;
            let keys = store.list_vaults().map_err(|error| format!("{error:?}"))?;
            Ok(json!({ "vaults": keys.iter().map(|key| key.trim_end_matches(".vault")).collect::<Vec<_>>() }))
        })(),
        "sync.probe" => (|| {
            // Whether the bucket already holds a vault to join, or is empty and can take a new one.
            let store = R2Store::new(&r2_from(request)?)?;
            match termio_sync::fetch_envelope(&store) {
                Ok(_) => Ok(json!({ "hasVault": true })),
                Err(termio_sync::SyncError::Empty) => Ok(json!({ "hasVault": false })),
                Err(error) => Err(error.to_string()),
            }
        })(),
        "cloudflare.tokenUrl" => Ok(json!({ "url": termio_sync::cloudflare::TOKEN_URL })),
        // One provider ("r2", "s3"), or every bucket when none is named.
        "sync.disable" => with_vault(|vault| {
            let provider = request["provider"].as_str();
            for (name, id) in TARGETS {
                if provider.is_none_or(|provider| provider == name) && vault.get(id).is_some() {
                    vault.remove(id).map_err(|error| error.to_string())?;
                }
            }
            Ok(json!({}))
        })
        .inspect(|_| sync_in_background()),
        "sync.run" => {
            sync_in_background();
            Ok(json!({}))
        }
        "sync.settings" => with_vault(|vault| {
            let mut targets = Map::new();
            for (name, id) in TARGETS {
                targets.insert(name.to_owned(), vault.get(id).filter(|_| sync_config(vault, id).is_some()).map(public).unwrap_or(Value::Null));
            }
            Ok(Value::Object(targets))
        }),
        "hostkey.answer" => (|| {
            let request_id = request["request"].as_u64().ok_or("missing request")?;
            let trust = request["trust"].as_bool().unwrap_or(false);
            let pending = PENDING.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new).remove(&request_id).ok_or("that question was already answered")?;
            if trust && request["remember"].as_bool().unwrap_or(true) {
                let key = &pending.key;
                with_vault(|vault| {
                    let data = json!({ "host": key.host, "port": key.port, "algorithm": key.algorithm, "fingerprint": key.fingerprint, "key": key.openssh });
                    vault.put("known_host", Some(&known_host_id(&key.host, key.port)), data).map_err(|error| error.to_string())
                })?;
                sync_in_background();
            }
            let _ = pending.answer.send(trust);
            Ok(json!({}))
        })(),
        "ssh.open" => (|| {
            let host = text(request, "host")?.to_owned();
            let (target, agent) = with_vault(|vault| {
                // Resumable sessions over QUIC unless the host opted out.
                let agent = vault.get(&host).is_none_or(|record| record.data["agent"].as_bool() != Some(false));
                Ok((target_from(vault, &host, 0)?, agent))
            })?;
            let id = registry().open(|id, surface| {
                let session = TerminalSession::new(id, surface.invalidator.clone());
                let verifier = Arc::new(VaultVerifier { session: id });
                session.set_predictive(std::env::var_os("TERMIO_NO_PREDICT").is_none());
                if agent {
                    session.attach(Box::new(AgentShell::connect(target, 80, 24, verifier, session.clone())));
                } else {
                    session.attach(Box::new(SshShell::connect(target, 80, 24, verifier, session.clone())));
                }
                Ok(session)
            })?;
            Ok(json!({ "id": id }))
        })(),
        "session.select" => (|| {
            use crate::session::{Handle, Select};
            let id = request["id"].as_u64().ok_or("missing id")? as u32;
            let point = |key: &str| (request[key]["x"].as_f64().unwrap_or(0.0) as f32, request[key]["y"].as_f64().unwrap_or(0.0) as f32);
            let action = match request["action"].as_str().unwrap_or("get") {
                "word" => Select::Word(point("at").0, point("at").1),
                "drag" => Select::Drag(if request["handle"] == "start" { Handle::Start } else { Handle::End }, point("at")),
                "all" => Select::All,
                "clear" => Select::Clear,
                _ => Select::Get,
            };
            let view = registry().with(id, |entry| entry.session.select(action)).ok_or("unknown session")?;
            Ok(json!({ "selection": view.map(|view| json!({
                "text": view.text,
                "start": { "x": view.start.0, "y": view.start.1 },
                "end": { "x": view.end.0, "y": view.end.1 },
                "cell": { "w": view.cell.0, "h": view.cell.1 },
                "dragged": view.dragged.map(|handle| if handle == Handle::Start { "start" } else { "end" }),
            })) }))
        })(),
        "session.paste" => (|| {
            let id = request["id"].as_u64().ok_or("missing id")? as u32;
            let text = request["text"].as_str().ok_or("missing text")?;
            let confirmed = request["confirmed"].as_bool().unwrap_or(false);
            let pasted = registry().with(id, |entry| entry.session.paste(text, confirmed)).ok_or("unknown session")?;
            Ok(json!({ "pasted": pasted }))
        })(),
        "session.search" | "session.searchNext" | "session.searchClear" => (|| {
            let id = request["id"].as_u64().ok_or("missing id")? as u32;
            let query = request["query"].as_str().unwrap_or("").to_owned();
            let backwards = request["backwards"].as_bool().unwrap_or(false);
            let count = registry()
                .with(id, |entry| match operation {
                    "session.search" => entry.session.search(&query),
                    "session.searchNext" => {
                        entry.session.search_step(backwards);
                        0
                    }
                    _ => {
                        entry.session.search_clear();
                        0
                    }
                })
                .ok_or("unknown session")?;
            Ok(json!({ "count": count }))
        })(),
        "import.sshConfig" => (|| {
            let path = crate::sshconfig::default_path().ok_or("no home folder")?;
            let text = std::fs::read_to_string(&path).map_err(|_| format!("{} not found", path.display()))?;
            Ok(scan_reply(crate::importers::from_ssh_config(&text), &path))
        })(),
        "import.scan" => (|| {
            let (scan, path) = match request["source"].as_str().unwrap_or("") {
                "sshConfig" => {
                    let path = crate::sshconfig::default_path().ok_or("no home folder")?;
                    let text = std::fs::read_to_string(&path).map_err(|_| format!("{} not found", path.display()))?;
                    (crate::importers::from_ssh_config(&text), path)
                }
                "filezilla" => {
                    let path = crate::importers::filezilla_path().ok_or("FileZilla's sitemanager.xml was not found: is FileZilla installed for this user?")?;
                    (crate::importers::from_filezilla_file(&path)?, path)
                }
                "termius" => {
                    let dir = crate::termius::data_dir().ok_or("Termius' local data was not found: is Termius installed and started once for this user?")?;
                    (crate::termius::scan()?, dir)
                }
                other => return Err(format!("unknown import source {other}")),
            };
            Ok(scan_reply(scan, &path))
        })(),
        "import.apply" => with_vault(|vault| {
            let import_keys = request["importKeys"].as_bool().unwrap_or(false);
            // Hosts from the last scan, by key, keep the passwords the UI never saw.
            let hosts: Vec<crate::importers::Host> = match request["keys"].as_array() {
                Some(chosen) => {
                    let scanned = LAST_SCAN.lock().unwrap_or_else(|p| p.into_inner());
                    chosen.iter().filter_map(|key| key.as_str()?.parse::<usize>().ok()).filter_map(|index| scanned.get(index).cloned()).collect()
                }
                None => request["hosts"]
                    .as_array()
                    .ok_or("missing hosts")?
                    .iter()
                    .map(|host| {
                        let field = |name: &str| host[name].as_str().filter(|value| !value.is_empty()).map(str::to_owned);
                        crate::importers::Host {
                            name: field("name").unwrap_or_default(),
                            address: field("address").unwrap_or_default(),
                            user: field("user"),
                            port: host["port"].as_u64().and_then(|port| u16::try_from(port).ok()),
                            identity_file: field("identityFile"),
                            jump: field("jump"),
                            group: field("group"),
                            password: None,
                            private_key: None,
                            passphrase: None,
                            key_name: None,
                        }
                    })
                    .collect(),
            };
            let mut created: HashMap<String, String> = HashMap::new();
            let mut keys: HashMap<String, String> = HashMap::new();
            for host in &hosts {
                let mut data = json!({ "name": host.name, "address": host.address, "user": host.user, "group": host.group.as_deref().unwrap_or("Imported") });
                if let Some(port) = host.port {
                    data["port"] = json!(port);
                }
                if let Some(password) = &host.password {
                    data["password"] = json!(password);
                }
                // A key comes either from the file a scanned host points at or, for Termius, from
                // that program's own store: the scan kept both out of the UI's sight.
                let source = match (import_keys, host.private_key.clone(), host.identity_file.as_deref()) {
                    (true, Some(private), _) => Some((host.key_name.clone().unwrap_or_else(|| host.name.clone()), private, host.passphrase.clone())),
                    (true, None, Some(file)) => std::fs::read_to_string(file).ok().map(|private| {
                        let label = std::path::Path::new(file).file_name().map_or(file.to_owned(), |name| name.to_string_lossy().into_owned());
                        (label, private, None)
                    }),
                    _ => None,
                };
                if let Some((label, private, passphrase)) = source {
                    let key_id = match keys.get(&label) {
                        Some(id) => Some(id.clone()),
                        None => termio_transport::keys::inspect(&private, passphrase.as_deref()).ok().filter(|info| !info.encrypted).and_then(|info| {
                            let mut data = json!({ "name": label, "algorithm": info.algorithm, "public": info.public, "fingerprint": info.fingerprint, "private": private });
                            if let Some(passphrase) = passphrase.as_deref() {
                                data["passphrase"] = json!(passphrase);
                            }
                            let record = put(vault, "key", None, data).ok()?;
                            keys.insert(label, record.id.clone());
                            Some(record.id)
                        }),
                    };
                    if let Some(id) = key_id {
                        data["key"] = json!(id);
                    }
                }
                let record = put(vault, "host", None, data)?;
                created.insert(host.name.clone(), record.id);
            }
            // ProxyJump names become host ids once every host exists.
            for host in &hosts {
                let Some(jump) = host.jump.as_deref() else { continue };
                let (Some(id), Some(jump_id)) = (created.get(&host.name), created.get(jump)) else { continue };
                if let Some(existing) = vault.get(id) {
                    let mut data = existing.data.clone();
                    data["jump"] = json!(jump_id);
                    put(vault, "host", Some(id), data)?;
                }
            }
            LAST_SCAN.lock().unwrap_or_else(|p| p.into_inner()).clear();
            Ok(json!({ "imported": created.len() }))
        })
        .inspect(|_| sync_in_background()),
        "agent.install" => text(request, "host").and_then(|host| install_agent(host.to_owned())),
        "audit.run" => text(request, "host").and_then(|host| run_audit(host.to_owned())),
        sftp if sftp.starts_with("sftp.") => sftp_logged(sftp, request),
        edit if edit.starts_with("edit.") => crate::watch::call(edit, request),
        // A local file's size and modification time (seconds), to compare with a remote one.
        "file.stat" => text(request, "path").and_then(|path| {
            let meta = std::fs::metadata(path).map_err(|error| error.to_string())?;
            let modified = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |since| since.as_secs());
            Ok(json!({ "size": meta.len(), "modified": modified, "directory": meta.is_dir() }))
        }),
        // A local folder's entries, to upload it with what is inside.
        "file.list" => text(request, "path").and_then(|path| {
            let entries = std::fs::read_dir(path).map_err(|error| error.to_string())?;
            Ok(json!(entries.filter_map(Result::ok).map(|entry| json!({ "name": entry.file_name().to_string_lossy(), "directory": entry.file_type().is_ok_and(|kind| kind.is_dir()) })).collect::<Vec<_>>()))
        }),
        _ => return None,
    })
}

/// The hosts of the last import scan, passwords included; `import.apply` picks from them by key.
static LAST_SCAN: Mutex<Vec<crate::importers::Host>> = Mutex::new(Vec::new());

/// A scan as the UI sees it: every host keyed by its index, its password as a flag, and whether
/// the vault already has a host at that address.
fn scan_reply(scan: crate::importers::Scan, path: &std::path::Path) -> Value {
    let known: Vec<(String, String, u64)> = vault()
        .as_ref()
        .map(|vault| {
            vault
                .list("host")
                .iter()
                .map(|record| {
                    let data = &record.data;
                    (data["address"].as_str().unwrap_or("").to_ascii_lowercase(), data["user"].as_str().unwrap_or("").to_owned(), data["port"].as_u64().unwrap_or(22))
                })
                .collect()
        })
        .unwrap_or_default();
    let hosts: Vec<Value> = scan
        .hosts
        .iter()
        .enumerate()
        .map(|(index, host)| {
            let exists = known.iter().any(|(address, user, port)| *address == host.address.to_ascii_lowercase() && user == host.user.as_deref().unwrap_or("") && *port == u64::from(host.port.unwrap_or(22)));
            json!({ "key": index.to_string(), "name": host.name, "address": host.address, "user": host.user, "port": host.port, "identityFile": host.identity_file, "jump": host.jump, "group": host.group, "hasPassword": host.password.is_some(), "hasKey": host.private_key.is_some(), "exists": exists })
        })
        .collect();
    let reply = json!({ "source": scan.source, "path": path.display().to_string(), "hosts": hosts, "skipped": scan.skipped });
    *LAST_SCAN.lock().unwrap_or_else(|p| p.into_inner()) = scan.hosts;
    reply
}

static SFTP: Mutex<Option<HashMap<u64, Arc<Sftp>>>> = Mutex::new(None);
static NEXT_SFTP: AtomicU64 = AtomicU64::new(1);

fn sftp_session(id: u64) -> Result<Arc<Sftp>, String> {
    SFTP.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new).get(&id).cloned().ok_or_else(|| "that file browser is closed".to_owned())
}

/// A running SFTP job: the file browser it belongs to, and the handle that stops it.
struct Job {
    browser: u64,
    task: tokio::task::AbortHandle,
}

/// The SFTP jobs still running, by request, so `sftp.cancel` can stop one and `sftp.close` all of a browser's.
static JOBS: Mutex<Option<HashMap<u64, Job>>> = Mutex::new(None);

fn jobs() -> MutexGuard<'static, Option<HashMap<u64, Job>>> {
    JOBS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Runs an SFTP job of file browser `browser` off the UI thread; its outcome arrives as
/// `sftp.result` with `request`.
fn sftp_job<F>(browser: u64, request: u64, job: impl FnOnce() -> F + Send + 'static)
where
    F: std::future::Future<Output = Result<Value, String>> + Send + 'static,
{
    // Held across the spawn: a job that ends at once still finds its handle there to remove.
    let mut running = jobs();
    let task = runtime().spawn(async move {
        let outcome = job().await;
        // Before the handle goes: `sftp_logged` takes a job without one as already logged.
        log_end(request, &outcome);
        let event = match outcome {
            Ok(value) => json!({ "type": "sftp.result", "request": request, "ok": true, "value": value }),
            Err(error) => json!({ "type": "sftp.result", "request": request, "ok": false, "error": error }),
        };
        jobs().get_or_insert_with(HashMap::new).remove(&request);
        events::emit(event);
    });
    running.get_or_insert_with(HashMap::new).insert(request, Job { browser, task: task.abort_handle() });
}

/// The Linux agent binary that ships with the app: `TERMIO_AGENT_BINARY`, else `agent/` next to
/// the executable, else this checkout's `dist/agent/`, else the copy embedded at build time
/// (written out to a temporary file for the upload).
fn agent_binary() -> Option<PathBuf> {
    const NAME: &str = "termio-agent-linux-x64";
    let beside = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("agent").join(NAME)));
    std::env::var_os("TERMIO_AGENT_BINARY")
        .map(PathBuf::from)
        .into_iter()
        .chain(beside)
        .chain([PathBuf::from("dist").join("agent").join(NAME)])
        .find(|path| path.is_file())
        .or_else(|| embedded_agent(NAME))
}

#[cfg(agent_embedded)]
fn embedded_agent(name: &str) -> Option<PathBuf> {
    static AGENT: &[u8] = include_bytes!(env!("TERMIO_AGENT_PATH"));
    let path = std::env::temp_dir().join(name);
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() == AGENT.len() as u64) && std::fs::read(&path).is_ok_and(|bytes| bytes == AGENT) {
        return Some(path);
    }
    std::fs::write(&path, AGENT).ok()?;
    Some(path)
}

#[cfg(not(agent_embedded))]
fn embedded_agent(_name: &str) -> Option<PathBuf> {
    None
}

/// Installs the agent on a host over SFTP into `~/.termio/bin`, where sessions look for it.
/// Progress and the outcome arrive as `agent.install` events.
fn install_agent(host: String) -> Result<Value, String> {
    let target = with_vault(|vault| target_from(vault, &host, 0))?;
    let binary = agent_binary().ok_or("the agent binary is not bundled with this build")?;
    runtime().spawn(async move {
        let step = |state: &str, message: String| events::emit(json!({ "type": "agent.install", "host": host, "state": state, "message": message }));
        let result = async {
            step("checking", "Checking the server…".into());
            let verifier: Arc<dyn Verifier> = Arc::new(VaultVerifier { session: 0 });
            let arch = termio_transport::ssh::exec_until(&target, verifier.clone(), "uname -sm; echo TERMIO-END", "TERMIO-END").await?;
            if !arch.contains("Linux") || !arch.contains("x86_64") {
                return Err(format!("only Linux x86_64 servers are supported for now (this one is {})", arch.lines().next().unwrap_or("?").trim()));
            }
            step("uploading", format!("Uploading the agent ({} KB)…", std::fs::metadata(&binary).map_or(0, |meta| meta.len() / 1024)));
            let sftp = Sftp::connect(&target, verifier.clone()).await?;
            let home = sftp.home().await?;
            for dir in [format!("{home}/.termio"), format!("{home}/.termio/bin")] {
                let _ = sftp.mkdir(&dir).await;
            }
            let temporary = format!("{home}/.termio/bin/termio-agent.new");
            sftp.upload(&binary, &temporary, |_| {}).await?;
            let output = termio_transport::ssh::exec_until(
                &target,
                verifier,
                "chmod 755 ~/.termio/bin/termio-agent.new && mv -f ~/.termio/bin/termio-agent.new ~/.termio/bin/termio-agent && ~/.termio/bin/termio-agent --version 2>/dev/null; echo TERMIO-INSTALLED",
                "TERMIO-INSTALLED",
            )
            .await?;
            Ok::<_, String>(output.lines().find(|line| line.contains("termio-agent")).unwrap_or("").trim().to_owned())
        }
        .await;
        match result {
            Ok(version) => step("done", if version.is_empty() { "Agent installed".into() } else { format!("Installed {version}") }),
            Err(error) => step("error", error),
        }
    });
    Ok(json!({}))
}

/// Audits a host with nothing installed on it (see [`crate::audit`]), as the `audit` settings
/// record allows. Progress and the report arrive as `audit` events; the last report of each host
/// stays in the vault as `audit:<host>`.
fn run_audit(host: String) -> Result<Value, String> {
    let (target, settings) = with_vault(|vault| Ok((target_from(vault, &host, 0)?, vault.get("audit").map(|record| record.data.clone()).unwrap_or(Value::Null))))?;
    let options = crate::audit::Options::from_settings(&settings)?;
    let script = crate::audit::script(&options);
    runtime().spawn(async move {
        let emit = {
            let host = host.clone();
            // `step` is the English text (older apps); `stepMessage` is what the UI translates.
            move |state: &str, step: &crate::msg::Msg| events::emit(json!({ "type": "audit", "host": host, "state": state, "step": step.text(), "stepMessage": step.json() }))
        };
        emit("running", &crate::msg::tr!("audit.step.connecting", "Connecting…"));
        let now = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64);
        let started = now();
        let verifier: Arc<dyn Verifier> = Arc::new(VaultVerifier { session: 0 });
        let progress = emit.clone();
        let output = termio_transport::ssh::exec_script(&target, verifier, "sh -s", &script, std::time::Duration::from_secs(900), move |section| progress("running", &crate::audit::step(section))).await;
        let output = match output {
            Ok(output) => output,
            Err(error) => return emit("error", &crate::msg::Msg::raw(error)),
        };
        // A host behind a jump host is not reachable from here: no port probing.
        let address = target.jump.is_none().then(|| target.host.clone());
        let progress = emit.clone();
        let analysis = tokio::task::spawn_blocking(move || crate::audit::analyze(&output, &options, address.as_deref(), &|step| progress("running", step))).await;
        let mut report = match analysis {
            Ok(report) => report,
            Err(error) => return emit("error", &crate::msg::tr!("audit.step.analysis-failed", "the analysis failed: {error}", error = error.to_string())),
        };
        report["host"] = json!(host);
        report["started"] = json!(started);
        report["finished"] = json!(now());
        if with_vault(|vault| vault.put("audit", Some(&format!("audit:{host}")), report.clone()).map_err(|error| error.to_string())).is_ok() {
            sync_in_background();
        }
        events::emit(json!({ "type": "audit", "host": host, "state": "done", "step": "", "report": report }));
    });
    Ok(json!({}))
}

/// A logged request: its file browser, the operation and what it acts on.
type Logged = (u64, String, Value);

/// The SFTP requests whose end is still to be logged.
static LOGGED: Mutex<Option<HashMap<u64, Logged>>> = Mutex::new(None);

fn logged() -> MutexGuard<'static, Option<HashMap<u64, Logged>>> {
    LOGGED.lock().unwrap_or_else(|p| p.into_inner())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64)
}

/// Runs a file browser's SFTP request with its start and its outcome in that browser's protocol
/// log, as `sftp.log` events. Requests without a browser and a request number (open, close,
/// cancel) are not logged here.
fn sftp_logged(operation: &str, request: &Value) -> Result<Value, String> {
    let (Some(id), Some(job)) = (request["id"].as_u64(), request["request"].as_u64()) else { return sftp_call(operation, request) };
    let op = operation.trim_start_matches("sftp.").to_owned();
    let detail: serde_json::Map<String, Value> = ["path", "remote", "local", "from", "to", "mode", "offset"]
        .into_iter()
        .filter_map(|field| request.get(field).filter(|value| !value.is_null()).map(|value| (field.to_owned(), value.clone())))
        .collect();
    let detail = Value::Object(detail);
    events::emit(json!({ "type": "sftp.log", "id": id, "request": job, "op": op, "state": "start", "time": now_ms(), "detail": detail }));
    logged().get_or_insert_with(HashMap::new).insert(job, (id, op, detail));
    let result = sftp_call(operation, request);
    // Ended already: refused before a job started, or answered at once without one.
    if result.is_err() || !jobs().get_or_insert_with(HashMap::new).contains_key(&job) {
        log_end(job, &result);
    }
    result
}

/// Logs how a logged request ended: the bytes moved, the entries listed or found, the items
/// changed, or the error.
fn log_end(request: u64, outcome: &Result<Value, String>) {
    let Some((id, op, detail)) = logged().get_or_insert_with(HashMap::new).remove(&request) else { return };
    let mut event = json!({ "type": "sftp.log", "id": id, "request": request, "op": op, "time": now_ms(), "detail": detail });
    match outcome {
        Ok(value) => {
            event["state"] = json!("ok");
            for field in ["bytes", "count", "changed"] {
                if let Some(number) = value.get(field) {
                    event[field] = number.clone();
                }
            }
            if let Some(entries) = value.as_array() {
                event["count"] = json!(entries.len());
            }
        }
        Err(error) => {
            event["state"] = json!(if error == "cancelled" { "cancelled" } else { "error" });
            event["message"] = json!(error);
        }
    }
    events::emit(event);
}

fn sftp_call(operation: &str, request: &Value) -> Result<Value, String> {
    let id = request["id"].as_u64().unwrap_or(0);
    let job = request["request"].as_u64().unwrap_or(0);
    let path = |field: &str| request[field].as_str().filter(|value| !value.is_empty()).map(str::to_owned).ok_or_else(|| format!("missing {field}"));
    match operation {
        "sftp.open" => {
            let host = text(request, "host")?.to_owned();
            let target = with_vault(|vault| target_from(vault, &host, 0))?;
            let id = NEXT_SFTP.fetch_add(1, Ordering::Relaxed);
            runtime().spawn(async move {
                let result = async {
                    let sftp = Sftp::connect(&target, Arc::new(VaultVerifier { session: 0 })).await?;
                    let home = sftp.home().await?;
                    Ok::<_, String>((sftp, home))
                }
                .await;
                match result {
                    Ok((sftp, home)) => {
                        SFTP.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new).insert(id, Arc::new(sftp));
                        events::emit(json!({ "type": "sftp.ready", "id": id, "home": home }));
                    }
                    Err(error) => events::emit(json!({ "type": "sftp.error", "id": id, "message": error })),
                }
            });
            Ok(json!({ "id": id }))
        }
        "sftp.close" => {
            SFTP.lock().unwrap_or_else(|p| p.into_inner()).get_or_insert_with(HashMap::new).remove(&id);
            // Its jobs stop with it: a transfer left running would go on writing a file the
            // host's next browser resumes.
            let owned: Vec<u64> = jobs().get_or_insert_with(HashMap::new).iter().filter(|(_, running)| running.browser == id).map(|(job, _)| *job).collect();
            for job in owned {
                cancel_job(job);
            }
            Ok(json!({}))
        }
        "sftp.queue.load" => {
            let host = text(request, "host")?;
            Ok(json!({ "transfers": load_queue(&queue_file())?.remove(host).unwrap_or_else(|| json!([])) }))
        }
        "sftp.queue.save" => {
            let host = text(request, "host")?;
            // Saves come from the UI thread (as the app closes) and the worker: held across the
            // write, the newest one seen per host is never undone by an older one landing late.
            let mut newest = QUEUE_SEQ.lock().unwrap_or_else(|p| p.into_inner());
            let seen = newest.get_or_insert_with(HashMap::new).entry(host.to_owned()).or_insert(0);
            let seq = request["seq"].as_u64().unwrap_or(0);
            if seq >= *seen {
                save_queue(&queue_file(), host, request["transfers"].clone())?;
                *seen = seq;
            }
            Ok(json!({}))
        }
        "sftp.list" => {
            let (sftp, dir) = (sftp_session(id)?, path("path")?);
            sftp_job(id, job, move || async move {
                let entries = sftp.list(&dir).await?;
                Ok(json!(entries.into_iter().map(entry_json).collect::<Vec<_>>()))
            });
            Ok(json!({}))
        }
        // Finds names under a folder; matches arrive as `sftp.found` while it runs, `sftp.cancel`
        // stops it. `limited`: it stopped at `limit`, and there may be more.
        "sftp.search" => {
            let (sftp, root) = (sftp_session(id)?, path("path")?);
            let query = search_query(request);
            sftp_job(id, job, move || async move {
                let mut batch = FoundBatch::new(job, events::emit);
                let count = sftp.search(&root, &query, |dir, entries| batch.add(dir, entries, std::time::Instant::now())).await?;
                // Its last matches and its end go out before the result.
                drop(batch);
                Ok(json!({ "count": count, "limited": query.limit.is_some_and(|limit| count >= limit) }))
            });
            Ok(json!({}))
        }
        "sftp.download" | "sftp.upload" => {
            let (sftp, remote, local) = (sftp_session(id)?, path("remote")?, PathBuf::from(path("local")?));
            let upload = operation == "sftp.upload";
            // A transfer that resumes: the bytes the target already has are not sent again.
            let offset = request["offset"].as_u64().unwrap_or(0);
            sftp_job(id, job, move || async move {
                let last = std::sync::Mutex::new(std::time::Instant::now());
                let progress = |done: u64| {
                    let mut last = last.lock().unwrap_or_else(|p| p.into_inner());
                    if last.elapsed() > std::time::Duration::from_millis(150) {
                        *last = std::time::Instant::now();
                        events::emit(json!({ "type": "sftp.progress", "request": job, "done": done }));
                    }
                };
                let bytes = if upload { sftp.upload_from(&local, &remote, offset, progress).await? } else { sftp.download_from(&remote, &local, offset, progress).await? };
                Ok(json!({ "bytes": bytes }))
            });
            Ok(json!({}))
        }
        "sftp.mkdir" => {
            let (sftp, dir) = (sftp_session(id)?, path("path")?);
            sftp_job(id, job, move || async move { sftp.mkdir(&dir).await.map(|_| json!({})) });
            Ok(json!({}))
        }
        "sftp.remove" => {
            let (sftp, target) = (sftp_session(id)?, path("path")?);
            let directory = request["directory"].as_bool().unwrap_or(false);
            let recursive = request["recursive"].as_bool().unwrap_or(false);
            sftp_job(id, job, move || async move {
                // What could not go is listed in the error; the rest is gone.
                if directory && recursive { sftp.remove_all(&target).await.and_then(|outcome| outcome.into_result()).map(|_| ()) } else { sftp.remove(&target, directory).await }.map(|_| json!({}))
            });
            Ok(json!({}))
        }
        "sftp.touch" => {
            let (sftp, target) = (sftp_session(id)?, path("path")?);
            sftp_job(id, job, move || async move { sftp.create_new(&target).await.map(|_| json!({})) });
            Ok(json!({}))
        }
        "sftp.cancel" => {
            cancel_job(request["target"].as_u64().ok_or("missing target")?);
            Ok(json!({}))
        }
        "sftp.rename" => {
            let (sftp, from, to) = (sftp_session(id)?, path("from")?, path("to")?);
            sftp_job(id, job, move || async move { sftp.rename(&from, &to).await.map(|_| json!({})) });
            Ok(json!({}))
        }
        "sftp.chmod" => {
            let (sftp, target) = (sftp_session(id)?, path("path")?);
            let mode = request["mode"].as_u64().filter(|mode| *mode <= 0o7777).ok_or("missing mode")? as u32;
            let scope = chmod_scope(request)?;
            sftp_job(id, job, move || async move {
                match scope {
                    Some(scope) => sftp.chmod_recursive(&target, mode, scope).await.and_then(|outcome| outcome.into_result()).map(|changed| json!({ "changed": changed })),
                    None => sftp.chmod(&target, mode).await.map(|_| json!({ "changed": 1 })),
                }
            });
            Ok(json!({}))
        }
        _ => Err(format!("unknown op '{operation}'")),
    }
}

/// An entry as the UI gets it; `link` is null for anything but a symbolic link.
fn entry_json(entry: RemoteEntry) -> Value {
    json!({ "name": entry.name, "directory": entry.directory, "size": entry.size, "modified": entry.modified, "mode": entry.mode, "link": entry.link, "owner": entry.owner, "group": entry.group })
}

/// A search's matches on their way to the UI as `sftp.found` events. The first goes at once,
/// then at most one event per `FOUND_EVERY`, each redrawing the results; the clock is checked
/// at every folder walked, so matches never wait on a walk through empty folders. Dropped, as
/// the search ends or is cancelled, it sends what it holds with `done`: a stopped search keeps
/// what it found, and the UI knows no more is coming.
struct FoundBatch<E: FnMut(Value)> {
    request: u64,
    emit: E,
    matches: Vec<Value>,
    sent: Option<std::time::Instant>,
}

const FOUND_EVERY: std::time::Duration = std::time::Duration::from_millis(200);

impl<E: FnMut(Value)> FoundBatch<E> {
    fn new(request: u64, emit: E) -> Self {
        Self { request, emit, matches: Vec::new(), sent: None }
    }

    fn add(&mut self, dir: &str, entries: Vec<RemoteEntry>, now: std::time::Instant) {
        self.matches.extend(entries.into_iter().map(|entry| found_json(dir, entry)));
        if !self.matches.is_empty() && self.sent.is_none_or(|sent| now.duration_since(sent) >= FOUND_EVERY) {
            self.send(false);
            self.sent = Some(now);
        }
    }

    fn send(&mut self, done: bool) {
        (self.emit)(json!({ "type": "sftp.found", "request": self.request, "found": std::mem::take(&mut self.matches), "done": done }));
    }
}

impl<E: FnMut(Value)> Drop for FoundBatch<E> {
    fn drop(&mut self) {
        self.send(true);
    }
}

/// An entry a search found, with the folder it is in.
fn found_json(dir: &str, entry: RemoteEntry) -> Value {
    let mut value = entry_json(entry);
    value["dir"] = json!(dir);
    value
}

/// `recursive` of `sftp.chmod`: `files`, `folders` or `all` below a folder; absent for the item alone.
fn chmod_scope(request: &Value) -> Result<Option<ChmodScope>, String> {
    match request.get("recursive").and_then(Value::as_str) {
        None => Ok(None),
        Some("files") => Ok(Some(ChmodScope::Files)),
        Some("folders") => Ok(Some(ChmodScope::Folders)),
        Some("all") => Ok(Some(ChmodScope::All)),
        Some(other) => Err(format!("unknown recursive '{other}'")),
    }
}

/// `sftp.search`: `pattern`, and optionally `minSize`/`maxSize` in bytes, `after`/`before` in
/// seconds since the epoch and the most matches wanted, `limit`.
fn search_query(request: &Value) -> SearchQuery {
    SearchQuery {
        pattern: request["pattern"].as_str().unwrap_or("").trim().to_owned(),
        min_size: request["minSize"].as_u64(),
        max_size: request["maxSize"].as_u64(),
        after: request["after"].as_u64(),
        before: request["before"].as_u64(),
        limit: request["limit"].as_u64(),
    }
}

/// The newest `sftp.queue.save` written per host.
static QUEUE_SEQ: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

/// Stops a running job; its `sftp.result` then reports it cancelled.
fn cancel_job(request: u64) {
    let running = jobs().get_or_insert_with(HashMap::new).remove(&request);
    if let Some(running) = running {
        running.task.abort();
        log_end(request, &Err("cancelled".to_owned()));
        events::emit(json!({ "type": "sftp.result", "request": request, "ok": false, "error": "cancelled" }));
    }
}

/// The unfinished transfers of each host, kept on this device beside the vault and never synced:
/// their local paths mean nothing on another device.
fn queue_file() -> PathBuf {
    path().with_file_name("transfers.json")
}

fn load_queue(file: &std::path::Path) -> Result<Map<String, Value>, String> {
    match std::fs::read(file) {
        // A damaged file holds no queue to go back to: start fresh, or every save would fail on it.
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(error.to_string()),
    }
}

/// Replaces the transfers kept for `host`; an empty list forgets the host.
fn save_queue(file: &std::path::Path, host: &str, transfers: Value) -> Result<(), String> {
    let mut queues = load_queue(file)?;
    if transfers.as_array().is_some_and(|list| !list.is_empty()) {
        queues.insert(host.to_owned(), transfers);
    } else {
        queues.remove(host);
    }
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    // Written aside and renamed over: a crash mid-write leaves the previous queue, not half of one.
    let partial = file.with_extension("json.new");
    std::fs::write(&partial, Value::Object(queues).to_string()).map_err(|error| error.to_string())?;
    std::fs::rename(&partial, file).map_err(|error| error.to_string())
}

/// The folder history, command use and when each host was last connected: kept on this device
/// beside the vault and named after it, sealed with its key, and never synced.
fn device_file() -> PathBuf {
    path().with_extension("device.sealed")
}

const DEVICE_AAD: &[u8] = b"termio device state v1";

/// The newest `device.save` written.
static DEVICE_SEQ: AtomicU64 = AtomicU64::new(0);

/// What `file` holds for `vault`; none when there is no file yet, or it is damaged or another vault's.
fn read_device(vault: &Vault, file: &std::path::Path) -> Result<Option<Map<String, Value>>, String> {
    match std::fs::read(file) {
        Ok(sealed) => Ok(vault.unseal(&sealed, DEVICE_AAD).ok().and_then(|plain| serde_json::from_slice(&plain).ok())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn load_device(vault: &Vault, file: &std::path::Path) -> Result<Value, String> {
    Ok(read_device(vault, file)?.map_or_else(|| json!({}), Value::Object))
}

fn save_device(vault: &Vault, file: &std::path::Path, state: &Value) -> Result<(), String> {
    if !state.is_object() {
        return Err("missing state".into());
    }
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    let partial = file.with_extension("sealed.new");
    {
        use std::io::Write;
        let mut out = std::fs::File::create(&partial).map_err(|error| error.to_string())?;
        // On disk before it replaces the last one: a crash after the rename finds it whole.
        out.write_all(&vault.seal(state.to_string().as_bytes(), DEVICE_AAD)).and_then(|()| out.sync_all()).map_err(|error| error.to_string())?;
    }
    std::fs::rename(&partial, file).map_err(|error| error.to_string())
}

/// Copies to `file`, once (a file this vault reads is the mark), what older versions saved in the
/// vault: the `folders` and `commands` settings records and each host's `lastConnected`. The vault
/// keeps them as they are for devices still on an older version; this one no longer writes them.
fn migrate_device(vault: &Vault, file: &std::path::Path) -> Result<(), String> {
    if read_device(vault, file)?.is_some() {
        return Ok(());
    }
    let setting = |id: &str| vault.get(id).filter(|record| record.kind == "settings").map(|record| record.data.clone()).unwrap_or_default();
    let (folders, commands) = (setting("folders"), setting("commands"));
    let connected: Map<String, Value> = vault
        .list("host")
        .into_iter()
        .filter_map(|host| Some((host.id.clone(), host.data.get("lastConnected").filter(|when| when.is_number())?.clone())))
        .collect();
    save_device(vault, file, &json!({ "folders": { "remote": folders["visits"], "local": folders["local"] }, "commands": commands["last"], "connected": connected }))
}

fn sync_settings(config: &R2Config) -> Value {
    json!({ "provider": if config.is_aws() { "s3" } else { "r2" }, "account": config.account, "bucket": config.bucket, "accessKey": config.access_key, "secretKey": config.secret_key, "endpoint": config.endpoint, "region": config.region, "name": config.name })
}

/// Points the vault at another file (tests).
#[cfg(test)]
pub fn use_path(path: PathBuf) {
    *PATH.lock().unwrap() = Some(path);
    *vault() = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(operation: &str, request: Value) -> Value {
        call(operation, &request).expect("a known op").unwrap_or_else(|error| panic!("{operation}: {error}"))
    }

    #[test]
    fn unfinished_transfers_are_kept_per_host_across_restarts() {
        let dir = std::env::temp_dir().join(format!("termio-queue-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let file = dir.join("transfers.json");
        assert!(load_queue(&file).unwrap().is_empty(), "no file yet: nothing to restore");
        let web = json!([{ "direction": "down", "remote": "/srv/a.iso", "local": "C:\\dl\\a.iso", "total": 10 }]);
        save_queue(&file, "web", web.clone()).unwrap();
        save_queue(&file, "db", json!([{ "direction": "up", "remote": "/b", "local": "b" }])).unwrap();
        let queues = load_queue(&file).unwrap();
        assert_eq!(queues["web"], web);
        assert_eq!(queues.len(), 2, "each host keeps its own list");
        save_queue(&file, "db", json!([])).unwrap();
        assert_eq!(load_queue(&file).unwrap().keys().collect::<Vec<_>>(), ["web"], "an empty list forgets the host");
        std::fs::write(&file, b"{\"web\": [tru").unwrap();
        assert!(load_queue(&file).unwrap().is_empty(), "a damaged file restores nothing");
        save_queue(&file, "db", json!([{ "direction": "up", "remote": "/b", "local": "b" }])).unwrap();
        assert_eq!(load_queue(&file).unwrap().keys().collect::<Vec<_>>(), ["db"], "and saving starts it fresh");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_an_older_version_kept_in_the_vault_is_copied_to_the_device_once() {
        let dir = std::env::temp_dir().join(format!("termio-device-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let fast = termio_vault::KdfParams { memory_kib: 64, iterations: 1, parallelism: 1 };
        let mut vault = Vault::create_with(&dir.join("vault.termio"), "pw", fast).unwrap();
        let file = dir.join("vault.device.sealed");
        let visits = json!({ "/srv/www": { "count": 3, "last": 10 } });
        let local = json!({ "C:\\work": { "count": 1, "last": 5 } });
        let folders = json!({ "visits": visits, "local": local });
        vault.put("settings", Some("folders"), folders.clone()).unwrap();
        vault.put("settings", Some("commands"), json!({ "last": { "lock": 100 } })).unwrap();
        let web = vault.put("host", None, json!({ "name": "web", "address": "10.0.0.5", "lastConnected": 1234 })).unwrap();
        let never = vault.put("host", None, json!({ "name": "never", "address": "10.0.0.6" })).unwrap();

        migrate_device(&vault, &file).unwrap();
        let expected = json!({ "folders": { "remote": visits, "local": local }, "commands": { "lock": 100 }, "connected": { web.id.clone(): 1234 } });
        assert_eq!(load_device(&vault, &file).unwrap(), expected);
        assert_eq!(vault.get("folders").map(|record| &record.data), Some(&folders), "devices on an older version keep their history");
        assert_eq!(vault.get("commands").map(|record| &record.data), Some(&json!({ "last": { "lock": 100 } })));
        assert!(!std::fs::read(&file).unwrap().windows(8).any(|bytes| bytes == b"/srv/www"), "sealed on disk");

        // An older version on another device saves its history again: it does not come back over this device's.
        vault.put("settings", Some("folders"), json!({ "visits": { "/old": { "count": 1, "last": 1 } } })).unwrap();
        let mine = json!({ "folders": { "remote": { "/mine": { "count": 1, "last": 2 } } } });
        save_device(&vault, &file, &mine).unwrap();
        migrate_device(&vault, &file).unwrap();
        assert_eq!(load_device(&vault, &file).unwrap(), mine);

        // Editing a host here sends this device's stamp along: the vault keeps the one older versions show.
        let saved = put(&mut vault, "host", Some(&web.id), json!({ "name": "web", "address": "10.0.0.5", "lastConnected": 5678 })).unwrap();
        assert_eq!(saved.data["lastConnected"], 1234);
        let saved = put(&mut vault, "host", Some(&never.id), json!({ "name": "never", "address": "10.0.0.6", "lastConnected": 5678 })).unwrap();
        assert!(saved.data.get("lastConnected").is_none());

        // A file left by a vault no longer at this path reads as nothing, and does not keep this one's history back.
        let mut other = Vault::create_with(&dir.join("other.termio"), "pw", fast).unwrap();
        other.put("settings", Some("commands"), json!({ "last": { "theirs": 7 } })).unwrap();
        assert_eq!(load_device(&other, &file).unwrap(), json!({}), "another vault's key reads nothing");
        migrate_device(&other, &file).unwrap();
        assert_eq!(load_device(&other, &file).unwrap()["commands"], json!({ "theirs": 7 }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A closed browser's transfers stop: none goes on writing a file its host's next browser resumes.
    #[test]
    fn closing_a_browser_stops_its_jobs_and_only_its_own() {
        struct Dropped(Arc<AtomicBool>);
        impl Drop for Dropped {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let (browser, other) = (u64::MAX - 100, u64::MAX - 101);
        let (mine, theirs) = (u64::MAX - 20, u64::MAX - 21);
        let stopped = Arc::new(AtomicBool::new(false));
        for (job, owner) in [(mine, browser), (theirs, other)] {
            let guard = (job == mine).then(|| Dropped(stopped.clone()));
            sftp_job(owner, job, move || async move {
                let _guard = guard;
                std::future::pending::<()>().await;
                Ok(json!({}))
            });
        }
        ok("sftp.close", json!({ "id": browser }));
        assert!(!jobs().get_or_insert_with(HashMap::new).contains_key(&mine));
        assert!(jobs().get_or_insert_with(HashMap::new).contains_key(&theirs), "another browser's job goes on");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !stopped.load(Ordering::SeqCst) {
            assert!(std::time::Instant::now() < deadline, "the job never stopped");
            std::thread::yield_now();
        }
        ok("sftp.cancel", json!({ "target": theirs }));
    }

    #[test]
    fn secrets_stay_in_the_core_and_survive_edits_from_the_ui() {
        let dir = std::env::temp_dir().join(format!("termio-app-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        use_path(dir.join("vault.termio"));
        assert_eq!(ok("vault.status", json!({}))["exists"], false);
        assert!(call("vault.create", &json!({ "password": "short" })).unwrap().is_err());
        ok("vault.create", json!({ "password": "long enough" }));

        let host = ok("records.put", json!({ "kind": "host", "data": { "name": "prod", "address": "10.0.0.5", "password": "hunter2" } }));
        assert_eq!(host["data"]["hasPassword"], true);
        assert!(host["data"].get("password").is_none(), "the password never goes back to the UI");
        let id = host["id"].as_str().unwrap();

        // The UI edits the name with the flags it was given and no password field.
        let mut edited = host["data"].clone();
        edited["name"] = json!("production");
        ok("records.put", json!({ "kind": "host", "id": id, "data": edited }));
        let target = with_vault(|vault| target_from(vault, id, 0)).unwrap();
        assert!(matches!(&target.auth[..], [Auth::Password(password)] if password.as_str() == "hunter2"), "the stored password is kept");
        assert_eq!((target.port, target.user.as_str()), (22, "root"));

        // A duplicate names the host it copies: the password comes along without passing the UI.
        let mut copy = host["data"].clone();
        copy["name"] = json!("production (copy)");
        let copied = ok("records.put", json!({ "kind": "host", "secretsFrom": id, "data": copy }));
        let copied_id = copied["id"].as_str().unwrap();
        assert_ne!(copied_id, id);
        assert_eq!(copied["data"]["hasPassword"], true);
        let target = with_vault(|vault| target_from(vault, copied_id, 0)).unwrap();
        assert!(matches!(&target.auth[..], [Auth::Password(password)] if password.as_str() == "hunter2"), "the duplicate signs in like the original");
        ok("records.remove", json!({ "id": copied_id }));

        let key = ok("keys.generate", json!({ "name": "laptop" }));
        assert!(key["data"]["public"].as_str().unwrap().starts_with("ssh-ed25519 "));
        assert_eq!(key["data"]["hasPrivate"], true);
        assert!(key["data"].get("private").is_none());
        assert_eq!(ok("records.list", json!({ "kind": "key" }))["records"].as_array().unwrap().len(), 1);

        // An AWS S3 bucket beside R2: its own settings record, no account, secret kept in the core.
        let s3 = R2Config { account: String::new(), bucket: "backup".into(), access_key: "AKIA".into(), secret_key: "s3-secret".into(), endpoint: None, region: Some("sa-east-1".into()), name: "termio".into() };
        with_vault(|vault| put(vault, "settings", Some(target_id(&s3)), sync_settings(&s3)).map(|_| ())).unwrap();
        let configs = with_vault(|vault| Ok(sync_configs(vault))).unwrap();
        assert_eq!(configs, std::slice::from_ref(&s3), "R2 is not set up, S3 is");
        let targets = ok("sync.settings", json!({}));
        assert!(targets["r2"].is_null());
        assert_eq!(targets["s3"]["data"]["region"], "sa-east-1");
        assert_eq!(targets["s3"]["data"]["hasSecretKey"], true);
        assert!(targets["s3"]["data"].get("secretKey").is_none());
        assert!(call("records.put", &json!({ "kind": "settings", "id": "sync.s3", "data": {} })).unwrap().is_err(), "sync settings go through sync.configure");
        ok("sync.disable", json!({ "provider": "r2" }));
        assert_eq!(with_vault(|vault| Ok(sync_configs(vault).len())).unwrap(), 1, "turning off R2 leaves S3");
        ok("sync.disable", json!({ "provider": "s3" }));
        assert!(ok("sync.settings", json!({}))["s3"].is_null());

        ok("vault.lock", json!({}));
        assert!(call("records.list", &json!({ "kind": "host" })).unwrap().is_err());
        assert!(call("vault.unlock", &json!({ "password": "wrong password" })).unwrap().is_err());
        ok("vault.unlock", json!({ "password": "long enough" }));
        assert_eq!(ok("records.list", json!({ "kind": "host" }))["records"][0]["data"]["name"], "production");

        // Two vaults in one folder: each keeps its own device history, and copies its own out of its vault.
        ok("device.save", json!({ "seq": 1, "state": { "commands": { "mine": 1 } } }));
        use_path(dir.join("other.termio"));
        ok("vault.create", json!({ "password": "long enough" }));
        ok("records.put", json!({ "kind": "settings", "id": "commands", "data": { "last": { "theirs": 2 } } }));
        assert_eq!(ok("device.load", json!({}))["state"]["commands"], json!({ "theirs": 2 }));
        use_path(dir.join("vault.termio"));
        ok("vault.unlock", json!({ "password": "long enough" }));
        assert_eq!(ok("device.load", json!({}))["state"], json!({ "commands": { "mine": 1 } }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chmod_and_search_requests_read_their_options() {
        assert_eq!(chmod_scope(&json!({ "mode": 0o755 })), Ok(None), "no recursion: the item alone");
        assert_eq!(chmod_scope(&json!({ "recursive": "files" })), Ok(Some(ChmodScope::Files)));
        assert_eq!(chmod_scope(&json!({ "recursive": "folders" })), Ok(Some(ChmodScope::Folders)));
        assert_eq!(chmod_scope(&json!({ "recursive": "all" })), Ok(Some(ChmodScope::All)));
        assert!(chmod_scope(&json!({ "recursive": "everything" })).is_err());
        let query = search_query(&json!({ "pattern": " *.log ", "minSize": 10, "before": 1_700_000_000, "limit": 1000 }));
        assert_eq!(query, SearchQuery { pattern: "*.log".into(), min_size: Some(10), max_size: None, after: None, before: Some(1_700_000_000), limit: Some(1000) });
    }

    #[test]
    fn entries_tell_the_ui_about_links_and_owners() {
        let entry = |link: Option<&str>| RemoteEntry { name: "www".into(), directory: true, size: 0, modified: 1, mode: 0o777, link: link.map(str::to_owned), owner: "ana".into(), group: "staff".into() };
        let linked = entry_json(entry(Some("/srv/www")));
        assert_eq!((&linked["link"], &linked["owner"], &linked["group"], &linked["directory"]), (&json!("/srv/www"), &json!("ana"), &json!("staff"), &json!(true)));
        assert!(entry_json(entry(None))["link"].is_null());
        let found = found_json("/srv", entry(None));
        assert_eq!((&found["dir"], &found["name"]), (&json!("/srv"), &json!("www")), "a match says which folder it is in");
    }

    #[test]
    fn search_matches_go_out_at_once_then_in_batches_and_none_are_lost_when_it_stops() {
        let sent = Arc::new(Mutex::new(Vec::<Value>::new()));
        let record = {
            let sent = sent.clone();
            move |event: Value| sent.lock().unwrap().push(event)
        };
        let entry = |name: &str| RemoteEntry { name: name.into(), directory: false, size: 0, modified: 0, mode: 0, link: None, owner: String::new(), group: String::new() };
        let names = |event: &Value| event["found"].as_array().unwrap().iter().map(|found| found["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        let start = std::time::Instant::now();
        let after = |ms: u64| start + std::time::Duration::from_millis(ms);
        let mut batch = FoundBatch::new(9, record);
        batch.add("/a", vec![], after(0));
        assert!(sent.lock().unwrap().is_empty(), "nothing found, nothing sent");
        batch.add("/a", vec![entry("one")], after(0));
        assert_eq!(sent.lock().unwrap().iter().map(names).collect::<Vec<_>>(), [["one"]], "the first match goes at once");
        batch.add("/b", vec![entry("two")], after(50));
        batch.add("/c", vec![], after(100));
        assert_eq!(sent.lock().unwrap().len(), 1, "then they wait for the next tick");
        batch.add("/d", vec![], after(250));
        assert_eq!(names(&sent.lock().unwrap()[1]), ["two"], "an empty folder walked past the tick sends what waits");
        batch.add("/e", vec![entry("three")], after(300));
        // As a cancelled job drops it.
        drop(batch);
        let sent = sent.lock().unwrap();
        assert_eq!((names(&sent[2]), &sent[2]["done"], &sent[2]["request"]), (vec!["three".to_owned()], &json!(true), &json!(9)), "a stop sends what was held, and the end");
        assert!(sent[..2].iter().all(|event| event["done"] == json!(false)));
    }

    /// A search runs as a job like a transfer: `sftp.cancel` stops it where it is.
    #[test]
    fn a_cancelled_sftp_job_stops_running() {
        struct Dropped(Arc<AtomicBool>);
        impl Drop for Dropped {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let stopped = Arc::new(AtomicBool::new(false));
        let guard = Dropped(stopped.clone());
        let request = u64::MAX - 7;
        sftp_job(0, request, move || async move {
            let _guard = guard;
            std::future::pending::<()>().await;
            Ok(json!({}))
        });
        assert!(jobs().get_or_insert_with(HashMap::new).contains_key(&request));
        ok("sftp.cancel", json!({ "target": request }));
        assert!(!jobs().get_or_insert_with(HashMap::new).contains_key(&request));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !stopped.load(Ordering::SeqCst) {
            assert!(std::time::Instant::now() < deadline, "the job never stopped");
            std::thread::yield_now();
        }
    }
}
