//! An interactive shell over SSH. One task per connection runs on a shared tokio runtime: it
//! connects (through a jump host when asked), checks the host key with the caller, signs in,
//! opens a pty and pumps bytes both ways. The UI side only queues commands, so it never blocks.
//!
//! Tuned for long, slow links: TCP_NODELAY so keystrokes are not held back, zlib compression
//! offered first, and keepalives that notice a dead link in under a minute.

use crate::monitor::Monitor;
use crate::{Sink, Transport};
use russh::client::{self, AuthResult, Handle};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, Preferred, compression};
use std::borrow::Cow;
use std::io;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::runtime::Runtime;
use tokio::sync::{mpsc, oneshot};
use zeroize::Zeroizing;

/// The runtime every SSH connection shares.
pub fn runtime() -> &'static Runtime {
    static RUNTIME: OnceLock<Runtime> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("termio-ssh")
            .enable_all()
            .build()
            .expect("start the SSH runtime")
    })
}

#[derive(Clone)]
pub enum Auth {
    Password(Zeroizing<String>),
    /// OpenSSH or PEM private key text.
    Key { private: Zeroizing<String>, passphrase: Option<Zeroizing<String>> },
    /// The keys the running ssh-agent holds (OpenSSH's pipe on Windows, $SSH_AUTH_SOCK elsewhere).
    Agent,
}

#[derive(Clone)]
pub struct Target {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Vec<Auth>,
    /// Reach this target through another SSH server (ProxyJump).
    pub jump: Option<Box<Target>>,
    pub forwards: Vec<Forward>,
    pub monitor: Monitor,
}

/// What the caller is asked about a server's key.
#[derive(Clone, Debug)]
pub struct HostKey {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    /// `SHA256:…`
    pub fingerprint: String,
    /// The `known_hosts` key text.
    pub openssh: String,
}

/// Decides whether to trust a server key. Answer through the sender, from any thread; dropping
/// it rejects.
pub trait Verifier: Send + Sync + 'static {
    fn verify(&self, key: HostKey, answer: oneshot::Sender<bool>);
}

enum Command {
    Write(Vec<u8>),
    Resize(u32, u32, u32, u32),
    Close,
}

/// The UI's half of an SSH shell.
pub struct SshShell {
    commands: mpsc::UnboundedSender<Command>,
}

impl Transport for SshShell {
    fn write(&self, bytes: &[u8]) -> io::Result<()> {
        self.commands.send(Command::Write(bytes.to_vec())).map_err(|_| io::Error::new(io::ErrorKind::NotConnected, "the connection is closed"))
    }

    fn resize(&self, columns: u16, lines: u16, width: u16, height: u16) -> io::Result<()> {
        let _ = self.commands.send(Command::Resize(columns as u32, lines as u32, width as u32, height as u32));
        Ok(())
    }

    fn close(&self) {
        let _ = self.commands.send(Command::Close);
    }
}

struct Client {
    verifier: Arc<dyn Verifier>,
    host: String,
    port: u16,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, server: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let key = server.public_key();
        let request = HostKey {
            host: self.host.clone(),
            port: self.port,
            algorithm: key.algorithm().to_string(),
            fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
            openssh: key.to_openssh().unwrap_or_default(),
        };
        let (answer, decision) = oneshot::channel();
        self.verifier.verify(request, answer);
        Ok(decision.await.unwrap_or(false))
    }
}

fn config() -> Arc<client::Config> {
    let preferred = Preferred { compression: Cow::Borrowed(&[compression::ZLIB_LEGACY, compression::ZLIB, compression::NONE]), ..Preferred::default() };
    Arc::new(client::Config {
        preferred,
        nodelay: true,
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        inactivity_timeout: None,
        ..Default::default()
    })
}

fn fail(context: &str, error: impl std::fmt::Display) -> String {
    format!("{context}: {error}")
}

async fn authenticate(handle: &mut Handle<Client>, target: &Target) -> Result<(), String> {
    if target.auth.is_empty() {
        return Err(format!("no password or key for {}@{}", target.user, target.host));
    }
    let mut last = String::from("the server refused every method");
    for method in &target.auth {
        let result = match method {
            Auth::Password(password) => handle.authenticate_password(&target.user, password.as_str()).await,
            Auth::Key { private, passphrase } => {
                let key = match crate::keys::load(private, passphrase.as_ref().map(|p| p.as_str())) {
                    Ok(key) => key,
                    Err(error) => {
                        last = error;
                        continue;
                    }
                };
                let hash = handle.best_supported_rsa_hash().await.ok().flatten().flatten();
                handle.authenticate_publickey(&target.user, PrivateKeyWithHashAlg::new(Arc::new(key), hash)).await
            }
            Auth::Agent => {
                match agent_sign_in(handle, &target.user).await {
                    Ok(true) => return Ok(()),
                    Ok(false) => last = "the ssh-agent's keys were not accepted".into(),
                    Err(error) => last = error,
                }
                continue;
            }
        };
        match result {
            Ok(AuthResult::Success) => return Ok(()),
            Ok(AuthResult::Failure { .. }) => {
                last = match method {
                    Auth::Password(_) => "wrong password".into(),
                    Auth::Key { .. } => "the server did not accept the key".into(),
                    Auth::Agent => "the ssh-agent's keys were not accepted".into(),
                }
            }
            Err(error) => return Err(fail("authentication", error)),
        }
    }
    Err(last)
}

/// Tries every key the running ssh-agent offers. `Ok(false)` when none was accepted.
async fn agent_sign_in(handle: &mut Handle<Client>, user: &str) -> Result<bool, String> {
    #[cfg(windows)]
    let mut agent = russh::keys::agent::client::AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await.map_err(|error| fail("ssh-agent", error))?;
    #[cfg(unix)]
    let mut agent = russh::keys::agent::client::AgentClient::connect_env().await.map_err(|error| fail("ssh-agent", error))?;
    let identities = agent.request_identities().await.map_err(|error| fail("ssh-agent", error))?;
    for identity in identities {
        let result = handle.authenticate_publickey_with(user, identity.public_key().into_owned(), None, &mut agent).await;
        if let Ok(AuthResult::Success) = result {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Opens the TCP connection with a short timeout per try, a few tries over every address. Some
/// paths (a NAT or load balancer that hashes the source port onto a dead backend, a firewall
/// that drops some SYNs) lose one connection attempt, SYN retransmits included, while a new
/// attempt from another source port gets through: waiting out the OS's ~21 s once would fail.
async fn dial(host: &str, port: u16) -> io::Result<tokio::net::TcpStream> {
    const TRIES: usize = 4;
    const TRY_FOR: Duration = Duration::from_secs(5);
    let addresses: Vec<_> = tokio::net::lookup_host((host, port)).await?.collect();
    let mut last = io::Error::new(io::ErrorKind::NotFound, "the address resolved to nothing");
    for _ in 0..TRIES {
        for address in &addresses {
            match tokio::time::timeout(TRY_FOR, tokio::net::TcpStream::connect(address)).await {
                Ok(Ok(stream)) => {
                    let _ = stream.set_nodelay(true);
                    return Ok(stream);
                }
                // Refused or unreachable is an answer: another try would get the same one.
                Ok(Err(error)) if error.kind() != io::ErrorKind::TimedOut => return Err(error),
                Ok(Err(error)) => last = error,
                Err(_) => last = io::Error::new(io::ErrorKind::TimedOut, format!("no answer after {TRIES} tries of {} s", TRY_FOR.as_secs())),
            }
        }
    }
    Err(last)
}

/// Connects to `target`, through its jump host if it has one. Returns the session handle and
/// the jump connections, which must stay alive as long as it does.
async fn connect(target: &Target, verifier: Arc<dyn Verifier>, sink: &dyn Sink) -> Result<(Handle<Client>, Vec<Handle<Client>>), String> {
    let client = Client { verifier: verifier.clone(), host: target.host.clone(), port: target.port };
    let (mut handle, hops) = match &target.jump {
        None => {
            let stream = dial(&target.host, target.port).await.map_err(|error| fail(&format!("connect to {}:{}", target.host, target.port), error))?;
            let handle = client::connect_stream(config(), stream, client).await.map_err(|error| fail(&format!("connect to {}:{}", target.host, target.port), error))?;
            (handle, Vec::new())
        }
        Some(jump) => {
            let (via, mut hops) = Box::pin(connect(jump, verifier, sink)).await?;
            let channel = via
                .channel_open_direct_tcpip(target.host.clone(), target.port as u32, "127.0.0.1", 0)
                .await
                .map_err(|error| fail(&format!("open {}:{} through {}", target.host, target.port, jump.host), error))?;
            hops.push(via);
            let handle = client::connect_stream(config(), channel.into_stream(), client).await.map_err(|error| fail(&format!("connect to {}", target.host), error))?;
            (handle, hops)
        }
    };
    sink.status("authenticating");
    authenticate(&mut handle, target).await?;
    Ok((handle, hops))
}

/// A local port carried to an address the server can reach (`ssh -L`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Forward {
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
}

/// How one connection attempt ended.
enum Ended {
    /// The user closed it, or the shell exited: `Some` carries a non-zero exit.
    Done(Option<String>),
    /// The link dropped after the shell was up: worth reconnecting.
    Lost(String),
    /// It never came up (refused key, wrong password): retrying would not help.
    Failed(String),
}

/// Pty size, kept across reconnects.
#[derive(Clone, Copy)]
struct Size(u32, u32, u32, u32);

/// Keystroke-to-echo time: what a person typing on a slow link actually feels.
struct Latency {
    sent: Option<tokio::time::Instant>,
    average: Option<f64>,
    reported: Option<tokio::time::Instant>,
}

impl Latency {
    fn echo(&mut self, sink: &dyn Sink) {
        let Some(sent) = self.sent.take() else { return };
        let sample = sent.elapsed().as_secs_f64() * 1000.0;
        let average = self.average.map_or(sample, |average| average * 0.7 + sample * 0.3);
        self.average = Some(average);
        if self.reported.is_none_or(|at| at.elapsed() > Duration::from_millis(800)) {
            self.reported = Some(tokio::time::Instant::now());
            sink.notice("latency", &format!("{}", average.round() as u64));
        }
    }
}

fn forward(handle: Arc<Handle<Client>>, rule: Forward, sink: Arc<dyn Sink>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let label = format!("{}:{}:{}", rule.local_port, rule.remote_host, rule.remote_port);
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", rule.local_port)).await {
            Ok(listener) => listener,
            Err(error) => return sink.notice("forward.error", &format!("{label} {error}")),
        };
        sink.notice("forward.up", &label);
        while let Ok((mut socket, peer)) = listener.accept().await {
            let _ = socket.set_nodelay(true);
            let handle = handle.clone();
            let rule = rule.clone();
            let sink = sink.clone();
            tokio::spawn(async move {
                match handle.channel_open_direct_tcpip(rule.remote_host.clone(), rule.remote_port as u32, peer.ip().to_string(), peer.port() as u32).await {
                    Ok(channel) => {
                        let mut stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                    }
                    Err(error) => sink.notice("forward.error", &format!("{}:{}:{} {error}", rule.local_port, rule.remote_host, rule.remote_port)),
                }
            });
        }
    })
}

async fn session(target: &Target, size: &mut Size, verifier: Arc<dyn Verifier>, sink: &Arc<dyn Sink>, commands: &mut mpsc::UnboundedReceiver<Command>) -> Ended {
    let (handle, _hops) = match connect(target, verifier, &**sink).await {
        Ok(connected) => connected,
        Err(error) => return Ended::Failed(error),
    };
    let handle = Arc::new(handle);
    let mut channel = match handle.channel_open_session().await {
        Ok(channel) => channel,
        Err(error) => return Ended::Lost(fail("open a session", error)),
    };
    let Size(columns, lines, width, height) = *size;
    if let Err(error) = channel.request_pty(false, "xterm-256color", columns, lines, width, height, &[]).await {
        return Ended::Lost(fail("request a terminal", error));
    }
    if let Err(error) = channel.request_shell(false).await {
        return Ended::Lost(fail("start the shell", error));
    }
    let mut tasks: Vec<_> = target.forwards.iter().map(|rule| forward(handle.clone(), rule.clone(), sink.clone())).collect();
    if target.monitor.enabled {
        tasks.push(crate::monitor::spawn(handle.clone(), target.monitor.interval, sink.clone()));
    }
    let stop = |tasks: &[tokio::task::JoinHandle<()>]| tasks.iter().for_each(|task| task.abort());
    sink.status("connected");
    let mut latency = Latency { sent: None, average: None, reported: None };
    let mut exit = None;
    let ended = loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(Command::Write(bytes)) => {
                    if latency.sent.is_none() {
                        latency.sent = Some(tokio::time::Instant::now());
                    }
                    if let Err(error) = channel.data_bytes(bytes).await {
                        break Ended::Lost(fail("send", error));
                    }
                }
                Some(Command::Resize(columns, lines, width, height)) => {
                    *size = Size(columns, lines, width, height);
                    let _ = channel.window_change(columns, lines, width, height).await;
                }
                Some(Command::Close) | None => {
                    let _ = channel.eof().await;
                    let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "en").await;
                    break Ended::Done(None);
                }
            },
            message = channel.wait() => match message {
                Some(ChannelMsg::Data { data }) => {
                    latency.echo(&**sink);
                    sink.data(&data);
                }
                Some(ChannelMsg::ExtendedData { data, .. }) => sink.data(&data),
                Some(ChannelMsg::ExitStatus { exit_status }) => exit = Some(exit_status),
                Some(ChannelMsg::Eof) => {}
                Some(ChannelMsg::Close) | None => {
                    break if exit.is_none() && handle.is_closed() {
                        Ended::Lost("the connection was lost".into())
                    } else {
                        Ended::Done(exit.filter(|code| *code != 0).map(|code| format!("exited with code {code}")))
                    };
                }
                Some(_) => {}
            },
        }
    };
    stop(&tasks);
    ended
}

/// Connects, and after a dropped link connects again with backoff until the user closes the
/// tab: on a flaky or long link the session comes back by itself.
async fn run(target: Target, columns: u32, lines: u32, verifier: Arc<dyn Verifier>, sink: Arc<dyn Sink>, mut commands: mpsc::UnboundedReceiver<Command>) -> Option<String> {
    let mut size = Size(columns, lines, 0, 0);
    let mut delay = Duration::from_secs(1);
    let mut connected_once = false;
    loop {
        sink.status(if connected_once { "reconnecting" } else { "connecting" });
        let ended = session(&target, &mut size, verifier.clone(), &sink, &mut commands).await;
        // A link that came up and then dropped starts the backoff over: a session that drops
        // now and then all day reconnects as fast the tenth time as the first.
        if matches!(ended, Ended::Lost(_)) {
            delay = Duration::from_secs(1);
        }
        match ended {
            Ended::Done(reason) => return reason,
            Ended::Failed(reason) if !connected_once => return Some(reason),
            Ended::Failed(reason) | Ended::Lost(reason) => {
                connected_once = true;
                sink.notice("reconnect", &format!("{reason}; retrying in {} s", delay.as_secs()));
                sink.data(format!("\r\n\x1b[2m[termio] {reason}. Reconnecting in {} s…\x1b[0m\r\n", delay.as_secs()).as_bytes());
                // Wait out the backoff, but a close request still ends it at once.
                let deadline = tokio::time::sleep(delay);
                tokio::pin!(deadline);
                loop {
                    tokio::select! {
                        _ = &mut deadline => break,
                        command = commands.recv() => match command {
                            Some(Command::Close) | None => return None,
                            Some(Command::Resize(columns, lines, width, height)) => size = Size(columns, lines, width, height),
                            Some(Command::Write(_)) => {}
                        },
                    }
                }
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        }
    }
}

impl SshShell {
    /// Starts connecting and returns at once; progress and output arrive on `sink`.
    pub fn connect(target: Target, columns: u16, lines: u16, verifier: Arc<dyn Verifier>, sink: Arc<dyn Sink>) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        runtime().spawn(async move {
            let reason = run(target, columns.max(1) as u32, lines.max(1) as u32, verifier, sink.clone(), rx).await;
            sink.closed(reason);
        });
        Self { commands: tx }
    }
}

/// Runs `command` on the server and returns its standard output once it has printed a line
/// containing `until` or ended, whichever comes first (a program that keeps running after its
/// announcement, like the agent, does not hold the caller).
pub async fn exec_until(target: &Target, verifier: Arc<dyn Verifier>, command: &str, until: &str) -> Result<String, String> {
    let (handle, _hops) = connect(target, verifier, &Quiet).await?;
    let mut channel = handle.channel_open_session().await.map_err(|error| fail("open a channel", error))?;
    channel.exec(true, command).await.map_err(|error| fail("run the command", error))?;
    let mut output = Vec::new();
    let collect = async {
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => {
                    output.extend_from_slice(&data);
                    if String::from_utf8_lossy(&output).lines().any(|line| line.contains(until)) {
                        break;
                    }
                }
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(20), collect).await;
    let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "en").await;
    Ok(String::from_utf8_lossy(&output).into_owned())
}

/// Feeds `input` to `command` on the server (a script for `sh -s`) and returns all it printed
/// once it ends, or what came so far when `limit` passes, followed by an `@@timeout` line. Each
/// output line that starts with `@@` goes to `section` as it arrives, for progress.
pub async fn exec_script(target: &Target, verifier: Arc<dyn Verifier>, command: &str, input: &str, limit: Duration, section: impl Fn(&str) + Send) -> Result<String, String> {
    let (handle, _hops) = connect(target, verifier, &Quiet).await?;
    let mut channel = handle.channel_open_session().await.map_err(|error| fail("open a channel", error))?;
    channel.exec(true, command).await.map_err(|error| fail("run the command", error))?;
    channel.data(input.as_bytes()).await.map_err(|error| fail("send the script", error))?;
    let _ = channel.eof().await;
    let mut output = Vec::new();
    let mut seen = 0;
    let collect = async {
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => {
                    output.extend_from_slice(&data);
                    while let Some(end) = output[seen..].iter().position(|byte| *byte == b'\n') {
                        if let Some(name) = String::from_utf8_lossy(&output[seen..seen + end]).strip_prefix("@@") {
                            section(name.trim());
                        }
                        seen += end + 1;
                    }
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    let finished = tokio::time::timeout(limit, collect).await.is_ok();
    let _ = handle.disconnect(russh::Disconnect::ByApplication, "", "en").await;
    let mut text = String::from_utf8_lossy(&output).into_owned();
    if !finished {
        text.push_str("\n@@timeout\n");
    }
    Ok(text)
}

/// One entry of a remote directory.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteEntry {
    pub name: String,
    pub directory: bool,
    pub size: u64,
    /// Seconds since the epoch.
    pub modified: u64,
    /// Permission bits (`0o755`), without the file type.
    pub mode: u32,
    /// Where a symbolic link points, as the server stores it (empty when it cannot be read);
    /// `directory`, `size`, `modified` and `mode` are then those of what it points to, which is
    /// also what a `chmod` of the link changes.
    pub link: Option<String>,
    /// The owner and group: names when the server's listing gives them, else the numeric ids;
    /// empty when it reports neither.
    pub owner: String,
    pub group: String,
}

/// Which items a recursive `chmod` changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChmodScope {
    Files,
    Folders,
    All,
}

impl ChmodScope {
    fn takes(self, directory: bool) -> bool {
        match self {
            Self::Files => !directory,
            Self::Folders => directory,
            Self::All => true,
        }
    }
}

/// What a remote search looks for. A name pattern with `*` or `?` must match the whole name;
/// any other pattern matches names containing it. Case is ignored. Size limits leave folders out.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchQuery {
    pub pattern: String,
    pub min_size: Option<u64>,
    pub max_size: Option<u64>,
    /// Modified at or after / before these times, in seconds since the epoch.
    pub after: Option<u64>,
    pub before: Option<u64>,
    /// The search stops once it found this many.
    pub limit: Option<u64>,
}

impl SearchQuery {
    pub fn matches(&self, entry: &RemoteEntry) -> bool {
        self.named(entry) && self.fits(entry)
    }

    fn named(&self, entry: &RemoteEntry) -> bool {
        let name = entry.name.to_lowercase();
        let pattern = self.pattern.to_lowercase();
        if pattern.contains(['*', '?']) { wildcard(&pattern.chars().collect::<Vec<_>>(), &name.chars().collect::<Vec<_>>()) } else { name.contains(&pattern) }
    }

    /// The size and date conditions.
    fn fits(&self, entry: &RemoteEntry) -> bool {
        let sized = (self.min_size.is_none() && self.max_size.is_none()) || (!entry.directory && self.min_size.is_none_or(|min| entry.size >= min) && self.max_size.is_none_or(|max| entry.size <= max));
        sized && self.after.is_none_or(|after| entry.modified >= after) && self.before.is_none_or(|before| entry.modified < before)
    }
}

/// `*` for any run of characters, `?` for one. On a mismatch only the last `*` takes one more
/// character, so the time stays within pattern length × name length.
fn wildcard(pattern: &[char], name: &[char]) -> bool {
    let (mut p, mut n) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while n < name.len() {
        if pattern.get(p) == Some(&'*') {
            star = Some((p, n));
            p += 1;
        } else if pattern.get(p).is_some_and(|c| *c == '?' || *c == name[n]) {
            p += 1;
            n += 1;
        } else if let Some((at, taken)) = star {
            star = Some((at, taken + 1));
            (p, n) = (at + 1, taken + 1);
        } else {
            return false;
        }
    }
    pattern[p..].iter().all(|c| *c == '*')
}

/// The owner and group columns of an `ls -l` style long name, which SFTP servers send with
/// each entry; the attributes themselves only carry numeric ids. A name with a space, or a
/// server with other columns, moves the link count and the size off their places: then none.
fn long_name_owners(long_name: &str, size: Option<u64>) -> Option<(String, String)> {
    let fields: Vec<&str> = long_name.split_whitespace().collect();
    let mode = fields.first()?.as_bytes();
    let ls = mode.len() >= 10 && b"-dlcbpsD".contains(&mode[0]) && mode[1..10].iter().all(|bit| b"-rwxsStTl".contains(bit));
    let number = |field: &str| field.parse::<u64>().ok().filter(|_| field.bytes().all(|byte| byte.is_ascii_digit()));
    let aligned = fields.len() >= 9 && number(fields[1]).is_some() && number(fields[4]).is_some_and(|listed| size.is_none_or(|size| size == listed));
    (ls && aligned).then(|| (fields[2].to_owned(), fields[3].to_owned()))
}

/// What a walk over a tree did: how many items it changed or deleted, and those it could not,
/// with why. One failure does not stop the walk.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct WalkOutcome {
    pub done: u64,
    pub failed: Vec<(String, String)>,
}

impl WalkOutcome {
    /// Counts or keeps one item's result; true when it went through.
    fn record(&mut self, path: &str, result: Result<(), String>) -> bool {
        match result {
            Ok(()) => {
                self.done += 1;
                true
            }
            Err(error) => {
                self.failed.push((path.to_owned(), error));
                false
            }
        }
    }

    /// The count when nothing failed; else how many failed, the first few with why.
    pub fn into_result(self) -> Result<u64, String> {
        const SHOWN: usize = 3;
        if self.failed.is_empty() {
            return Ok(self.done);
        }
        let mut text = format!("{} item(s) failed: ", self.failed.len());
        text.push_str(&self.failed.iter().take(SHOWN).map(|(path, error)| format!("{path}: {error}")).collect::<Vec<_>>().join("; "));
        if self.failed.len() > SHOWN {
            text.push_str(&format!("; and {} more", self.failed.len() - SHOWN));
        }
        Err(text)
    }
}

fn child_path(dir: &str, name: &str) -> String {
    format!("{}/{}", dir.trim_end_matches('/'), name)
}

/// Links resolved at once: a request queued behind thousands of others would run past the
/// session's 10-second reply timeout.
const LINKS_AT_ONCE: usize = 32;

/// One line of a directory listing, as the server sent it.
struct Listed {
    name: String,
    long_name: String,
    attrs: russh_sftp::protocol::FileAttributes,
}

/// An open remote directory: closed even when the listing is dropped half-way, as a cancelled
/// job drops it, so the server is not left holding the handle.
struct OpenDir {
    raw: Arc<russh_sftp::client::RawSftpSession>,
    handle: Option<russh_sftp::protocol::SftpHandle>,
}

impl OpenDir {
    async fn close(mut self) -> Result<(), String> {
        let Some(handle) = self.handle.take() else { return Ok(()) };
        self.raw.close(handle).await.map(|_| ()).map_err(|error| error.to_string())
    }
}

impl Drop for OpenDir {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            let raw = self.raw.clone();
            runtime().spawn(async move {
                let _ = raw.close(handle).await;
            });
        }
    }
}

/// A file transfer session on its own connection, so a big copy never slows the shell.
pub struct Sftp {
    session: russh_sftp::client::SftpSession,
    /// Listings go through the raw protocol on a second channel: only it keeps the long names.
    /// None when the server allows one channel; listings then show numeric owners.
    raw: Option<Arc<russh_sftp::client::RawSftpSession>>,
    _handle: Handle<Client>,
    _hops: Vec<Handle<Client>>,
}

struct Quiet;
impl Sink for Quiet {
    fn data(&self, _: &[u8]) {}
    fn closed(&self, _: Option<String>) {}
}

impl Sftp {
    pub async fn connect(target: &Target, verifier: Arc<dyn Verifier>) -> Result<Self, String> {
        let (handle, hops) = connect(target, verifier, &Quiet).await?;
        let channel = handle.channel_open_session().await.map_err(|error| fail("open a channel", error))?;
        channel.request_subsystem(true, "sftp").await.map_err(|error| fail("start SFTP", error))?;
        let session = russh_sftp::client::SftpSession::new(channel.into_stream()).await.map_err(|error| fail("SFTP", error))?;
        let raw = Self::listing_channel(&handle).await;
        Ok(Self { session, raw, _handle: handle, _hops: hops })
    }

    /// The second SFTP channel, for listings with long names; none when the server refuses it
    /// (OpenSSH's `MaxSessions 1`, a subsystem limit).
    async fn listing_channel(handle: &Handle<Client>) -> Option<Arc<russh_sftp::client::RawSftpSession>> {
        let mut channel = handle.channel_open_session().await.ok()?;
        channel.request_subsystem(true, "sftp").await.ok()?;
        loop {
            match channel.wait().await? {
                ChannelMsg::Success => break,
                ChannelMsg::Failure => return None,
                _ => {}
            }
        }
        let raw = russh_sftp::client::RawSftpSession::new(channel.into_stream());
        raw.init().await.ok()?;
        Some(Arc::new(raw))
    }

    async fn read_dir(&self, path: &str) -> Result<Vec<Listed>, String> {
        use russh_sftp::client::error::Error;
        let Some(raw) = &self.raw else {
            let entries = self.session.read_dir(path).await.map_err(|error| error.to_string())?;
            return Ok(entries.map(|entry| Listed { name: entry.file_name(), long_name: String::new(), attrs: entry.metadata() }).collect());
        };
        let handle = raw.opendir(path).await.map_err(|error| error.to_string())?.handle;
        let open = OpenDir { raw: raw.clone(), handle: Some(handle.clone()) };
        let mut files = Vec::new();
        let ended = loop {
            match raw.readdir(&handle).await {
                Ok(name) => files.extend(name.files.into_iter().map(|file| Listed { name: file.filename, long_name: file.longname, attrs: file.attrs })),
                Err(Error::Status(status)) if status.status_code == russh_sftp::protocol::StatusCode::Eof => break Ok(()),
                Err(error) => break Err(error.to_string()),
            }
        };
        let closed = open.close().await;
        ended.and(closed.map(|_| files))
    }

    /// A folder's entries as the server lists them: a link is marked, with an empty target, and
    /// keeps its own attributes; nothing is asked about what it points to.
    async fn entries(&self, path: &str) -> Result<Vec<RemoteEntry>, String> {
        let listed = self.read_dir(path).await?;
        Ok(listed
            .into_iter()
            .filter(|file| file.name != "." && file.name != "..")
            .map(|file| {
                let attrs = &file.attrs;
                let ids = || (attrs.uid.map(|uid| uid.to_string()).unwrap_or_default(), attrs.gid.map(|gid| gid.to_string()).unwrap_or_default());
                let (owner, group) = long_name_owners(&file.long_name, attrs.size).unwrap_or_else(ids);
                RemoteEntry {
                    directory: attrs.file_type().is_dir(),
                    size: attrs.size.unwrap_or(0),
                    modified: attrs.mtime.unwrap_or(0) as u64,
                    mode: attrs.permissions.unwrap_or(0) & 0o7777,
                    link: attrs.file_type().is_symlink().then(String::new),
                    owner,
                    group,
                    name: file.name,
                }
            })
            .collect())
    }

    /// Fills in where the links among `entries` of `dir` point, and what they point to, several
    /// at a time. A broken link stays a file with its own attributes.
    async fn resolve_links(&self, dir: &str, entries: &mut [RemoteEntry]) {
        use futures_util::StreamExt;
        let links: Vec<(usize, String)> = entries.iter().enumerate().filter(|(_, entry)| entry.link.is_some()).map(|(index, entry)| (index, child_path(dir, &entry.name))).collect();
        let resolved: Vec<_> = futures_util::stream::iter(links)
            .map(|(index, path)| async move {
                let (target, attrs) = tokio::join!(self.session.read_link(path.as_str()), self.session.metadata(path.as_str()));
                (index, target.unwrap_or_default(), attrs.ok())
            })
            .buffered(LINKS_AT_ONCE)
            .collect()
            .await;
        for (index, target, attrs) in resolved {
            let entry = &mut entries[index];
            entry.link = Some(target);
            if let Some(attrs) = attrs {
                entry.directory = attrs.file_type().is_dir();
                entry.size = if entry.directory { 0 } else { attrs.size.unwrap_or(0) };
                entry.modified = attrs.mtime.unwrap_or(0) as u64;
                entry.mode = attrs.permissions.unwrap_or(0) & 0o7777;
            }
        }
    }

    pub async fn home(&self) -> Result<String, String> {
        self.session.canonicalize(".").await.map_err(|error| error.to_string())
    }

    /// Directories first, then by name. A link to a folder counts as a folder.
    pub async fn list(&self, path: &str) -> Result<Vec<RemoteEntry>, String> {
        let mut entries = self.entries(path).await?;
        self.resolve_links(path, &mut entries).await;
        entries.sort_by(|a, b| b.directory.cmp(&a.directory).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
        Ok(entries)
    }

    /// Streams a remote file to disk; `progress` gets the bytes done so far.
    pub async fn download(&self, remote: &str, local: &std::path::Path, progress: impl Fn(u64)) -> Result<u64, String> {
        self.download_from(remote, local, 0, progress).await
    }

    /// Streams a remote file to disk from byte `offset` on, at the same place in the local file:
    /// 0 replaces the local file, more resumes one that stopped short. An offset past the end of
    /// either file starts over from 0. The local copy takes the remote modification time.
    /// Returns the full size, `offset` included.
    pub async fn download_from(&self, remote: &str, local: &std::path::Path, offset: u64, progress: impl Fn(u64)) -> Result<u64, String> {
        use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
        let mut source = self.session.open(remote).await.map_err(|error| error.to_string())?;
        let attrs = source.metadata().await.map_err(|error| error.to_string())?;
        let modified = attrs.mtime;
        let have = if offset > 0 { tokio::fs::metadata(local).await.map(|meta| meta.len()).ok() } else { None };
        let offset = if have.is_some_and(|have| offset <= have) && attrs.size.is_none_or(|size| offset <= size) { offset } else { 0 };
        let mut target = if offset == 0 { tokio::fs::File::create(local).await } else { tokio::fs::OpenOptions::new().write(true).open(local).await }.map_err(|error| error.to_string())?;
        if offset > 0 {
            // Anything past `offset` is not known to match the remote file: it comes again.
            target.set_len(offset).await.map_err(|error| error.to_string())?;
            source.seek(std::io::SeekFrom::Start(offset)).await.map_err(|error| error.to_string())?;
            target.seek(std::io::SeekFrom::Start(offset)).await.map_err(|error| error.to_string())?;
        }
        let mut buffer = vec![0u8; 256 * 1024];
        let mut done = offset;
        loop {
            let read = source.read(&mut buffer).await.map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            target.write_all(&buffer[..read]).await.map_err(|error| error.to_string())?;
            done += read as u64;
            progress(done);
        }
        target.flush().await.map_err(|error| error.to_string())?;
        if let Some(seconds) = modified {
            let file = target.into_std().await;
            file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds.into())).map_err(|error| error.to_string())?;
        }
        Ok(done)
    }

    pub async fn upload(&self, local: &std::path::Path, remote: &str, progress: impl Fn(u64)) -> Result<u64, String> {
        self.upload_from(local, remote, 0, progress).await
    }

    /// Sends a local file from byte `offset` on, writing it at the same place in the remote file:
    /// 0 replaces the remote file, more resumes one that stopped short. The remote copy takes the
    /// local modification time. Returns the full size sent.
    pub async fn upload_from(&self, local: &std::path::Path, remote: &str, offset: u64, progress: impl Fn(u64)) -> Result<u64, String> {
        use russh_sftp::protocol::OpenFlags;
        use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
        let mut source = tokio::fs::File::open(local).await.map_err(|error| error.to_string())?;
        let mut target = if offset == 0 {
            self.session.create(remote).await
        } else {
            self.session.open_with_flags(remote, OpenFlags::WRITE).await
        }
        .map_err(|error| error.to_string())?;
        if offset > 0 {
            source.seek(std::io::SeekFrom::Start(offset)).await.map_err(|error| error.to_string())?;
            target.seek(std::io::SeekFrom::Start(offset)).await.map_err(|error| error.to_string())?;
        }
        let mut buffer = vec![0u8; 256 * 1024];
        let mut done = offset;
        loop {
            let read = source.read(&mut buffer).await.map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            target.write_all(&buffer[..read]).await.map_err(|error| error.to_string())?;
            done += read as u64;
            progress(done);
        }
        target.shutdown().await.map_err(|error| error.to_string())?;
        let meta = source.metadata().await.map_err(|error| error.to_string())?;
        let modified = meta.modified().map_err(|error| error.to_string())?;
        let seconds = |time: std::time::SystemTime| time.duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs() as u32);
        let mut attrs = russh_sftp::protocol::FileAttributes::empty();
        attrs.mtime = Some(seconds(modified));
        attrs.atime = Some(seconds(meta.accessed().unwrap_or(modified)));
        // Some servers refuse to set times (a file owned by another user); the bytes arrived all the same.
        let _ = self.session.set_metadata(remote, attrs).await;
        Ok(done)
    }

    pub async fn mkdir(&self, path: &str) -> Result<(), String> {
        self.session.create_dir(path).await.map_err(|error| error.to_string())
    }

    pub async fn remove(&self, path: &str, directory: bool) -> Result<(), String> {
        if directory { self.session.remove_dir(path).await } else { self.session.remove_file(path).await }.map_err(|error| error.to_string())
    }

    /// Deletes a folder and everything inside it, each folder once it is empty. Links are removed
    /// themselves, never what they point to. What cannot go is passed over and reported; the
    /// folders holding it stay.
    pub async fn remove_all(&self, path: &str) -> Result<WalkOutcome, String> {
        let mut outcome = WalkOutcome::default();
        if self.is_link(path).await? {
            let removed = self.session.remove_file(path).await.map_err(|error| error.to_string());
            outcome.record(path, removed);
            return Ok(outcome);
        }
        let root = if path == "/" { path } else { path.trim_end_matches('/') };
        let mut kept = std::collections::HashSet::new();
        let mut stack = vec![(root.to_owned(), false)];
        while let Some((dir, emptied)) = stack.pop() {
            if emptied {
                if !kept.contains(&dir) {
                    let removed = self.session.remove_dir(&dir).await.map_err(|error| error.to_string());
                    if !outcome.record(&dir, removed) {
                        keep_above(&mut kept, root, &dir);
                    }
                }
                continue;
            }
            stack.push((dir.clone(), true));
            let entries = match self.entries(&dir).await {
                Ok(entries) => entries,
                Err(error) => {
                    keep_above(&mut kept, root, &dir);
                    kept.insert(dir.clone());
                    outcome.failed.push((dir, error));
                    continue;
                }
            };
            for entry in entries {
                let child = child_path(&dir, &entry.name);
                if entry.directory && entry.link.is_none() {
                    stack.push((child, false));
                } else {
                    let removed = self.session.remove_file(&child).await.map_err(|error| error.to_string());
                    if !outcome.record(&child, removed) {
                        keep_above(&mut kept, root, &child);
                    }
                }
            }
        }
        Ok(outcome)
    }

    /// Makes an empty file; fails when something already has that name.
    pub async fn create_new(&self, path: &str) -> Result<(), String> {
        use russh_sftp::protocol::OpenFlags;
        use tokio::io::AsyncWriteExt;
        let mut file = self.session.open_with_flags(path, OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE).await.map_err(|error| error.to_string())?;
        file.shutdown().await.map_err(|error| error.to_string())
    }

    pub async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        self.session.rename(from, to).await.map_err(|error| error.to_string())
    }

    /// `chmod`: sets the permission bits (`0o755`) and leaves the rest of the attributes alone.
    pub async fn chmod(&self, path: &str, mode: u32) -> Result<(), String> {
        let mut attrs = russh_sftp::protocol::FileAttributes::empty();
        attrs.permissions = Some(mode & 0o7777);
        self.session.set_metadata(path, attrs).await.map_err(|error| error.to_string())
    }

    async fn is_link(&self, path: &str) -> Result<bool, String> {
        Ok(self.session.symlink_metadata(path).await.map_err(|error| error.to_string())?.file_type().is_symlink())
    }

    /// `chmod` of a folder and everything below it, each item, `path` itself included, only when
    /// `scope` takes it. Links are neither changed nor followed, one at `path` neither: a `chmod`
    /// of a link changes what it points to. A folder changes before it is opened when the new
    /// mode lets its owner in, so one that could not be read can be now; after its contents
    /// otherwise, so a mode that shuts it does not stop the walk. What fails is passed over and
    /// reported.
    pub async fn chmod_recursive(&self, path: &str, mode: u32, scope: ChmodScope) -> Result<WalkOutcome, String> {
        let root = self.session.symlink_metadata(path).await.map_err(|error| error.to_string())?.file_type();
        let mut outcome = WalkOutcome::default();
        if root.is_symlink() {
            return Ok(outcome);
        }
        if !root.is_dir() {
            if scope.takes(false) {
                let changed = self.chmod(path, mode).await;
                outcome.record(path, changed);
            }
            return Ok(outcome);
        }
        let opens = mode & 0o500 == 0o500;
        let mut stack = vec![(path.to_owned(), false)];
        while let Some((dir, walked)) = stack.pop() {
            if scope.takes(true) && walked != opens {
                let changed = self.chmod(&dir, mode).await;
                outcome.record(&dir, changed);
            }
            if walked {
                continue;
            }
            stack.push((dir.clone(), true));
            let entries = match self.entries(&dir).await {
                Ok(entries) => entries,
                Err(error) => {
                    outcome.failed.push((dir, error));
                    continue;
                }
            };
            for entry in entries {
                if entry.link.is_some() {
                    continue;
                }
                let child = child_path(&dir, &entry.name);
                if entry.directory {
                    stack.push((child, false));
                } else if scope.takes(false) {
                    let changed = self.chmod(&child, mode).await;
                    outcome.record(&child, changed);
                }
            }
        }
        Ok(outcome)
    }

    /// Walks the tree under `root`, folder by folder and never through links, handing `found`
    /// each folder walked with its matches, none as often as not, so the caller hears of
    /// progress through empty folders too; only links whose names match are asked
    /// what they point to. A folder below `root` that cannot be read is passed over: a search
    /// across a tree routinely meets some. Stops at `query.limit`. Returns how many matched.
    pub async fn search(&self, root: &str, query: &SearchQuery, mut found: impl FnMut(&str, Vec<RemoteEntry>)) -> Result<u64, String> {
        let mut count = 0;
        let mut queue = std::collections::VecDeque::from([root.to_owned()]);
        while let Some(dir) = queue.pop_front() {
            if query.limit.is_some_and(|limit| count >= limit) {
                break;
            }
            let entries = match self.entries(&dir).await {
                Ok(entries) => entries,
                Err(error) if dir == root => return Err(error),
                Err(_) => continue,
            };
            let mut named = Vec::new();
            for entry in entries {
                if entry.directory && entry.link.is_none() {
                    queue.push_back(child_path(&dir, &entry.name));
                }
                if query.named(&entry) {
                    named.push(entry);
                }
            }
            self.resolve_links(&dir, &mut named).await;
            let mut matches: Vec<RemoteEntry> = named.into_iter().filter(|entry| query.fits(entry)).collect();
            if let Some(limit) = query.limit {
                matches.truncate((limit - count) as usize);
            }
            count += matches.len() as u64;
            found(&dir, matches);
        }
        Ok(count)
    }
}

/// Marks the folders between `path` and `root`, `root` included, as kept: what they hold could
/// not all be deleted.
fn keep_above(kept: &mut std::collections::HashSet<String>, root: &str, path: &str) {
    let mut path = path;
    while path.len() > root.len() {
        let Some((parent, _)) = path.rsplit_once('/') else { break };
        kept.insert(parent.to_owned());
        path = parent;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::{self, Auth as ServerAuth, Msg, Server as _, Session};
    use russh::{Channel, ChannelId};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    type Execs = std::collections::HashMap<ChannelId, (String, Vec<u8>)>;

    /// A server that accepts one password and echoes the pty back, prefixed.
    #[derive(Clone)]
    struct Echo {
        sizes: Arc<Mutex<Vec<(u32, u32)>>>,
        /// Session channels: data on forwarded channels belongs to the forward.
        shells: Arc<Mutex<Vec<ChannelId>>>,
        /// Open session channels, until one becomes an SFTP subsystem.
        channels: Arc<Mutex<std::collections::HashMap<ChannelId, Channel<Msg>>>>,
        files: Arc<Mutex<MemoryFs>>,
        /// Whether `termio-agent serve` exists on this "server".
        agent: bool,
        /// The agents it started, to check when they end.
        agents: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
        /// SFTP channels allowed per connection, as OpenSSH's `MaxSessions`; None for any.
        sftp_limit: Option<usize>,
        /// SFTP channels this connection started: each connection gets its own copy.
        sftp_started: usize,
        /// Commands it was asked to run other than the agent, which it refuses, and any input
        /// sent on their channels.
        execs: Arc<Mutex<Execs>>,
        /// Session channels the client has not closed.
        open: Arc<Mutex<std::collections::HashSet<ChannelId>>>,
        /// How long the next session channel takes to open, as over a link that stalls.
        stall: Arc<Mutex<Duration>>,
    }

    impl server::Server for Echo {
        type Handler = Self;
        fn new_client(&mut self, _: Option<std::net::SocketAddr>) -> Self {
            self.clone()
        }
    }

    impl server::Handler for Echo {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<ServerAuth, Self::Error> {
            Ok(if user == "termio" && password == "secret" { ServerAuth::Accept } else { ServerAuth::reject() })
        }

        async fn channel_open_session(&mut self, channel: Channel<Msg>, reply: server::ChannelOpenHandle, _session: &mut Session) -> Result<(), Self::Error> {
            let stall = std::mem::take(&mut *self.stall.lock().unwrap());
            tokio::time::sleep(stall).await;
            self.shells.lock().unwrap().push(channel.id());
            self.open.lock().unwrap().insert(channel.id());
            self.channels.lock().unwrap().insert(channel.id(), channel);
            reply.accept().await;
            Ok(())
        }

        async fn channel_close(&mut self, channel: ChannelId, _session: &mut Session) -> Result<(), Self::Error> {
            self.open.lock().unwrap().remove(&channel);
            Ok(())
        }

        async fn exec_request(&mut self, channel: ChannelId, command: &[u8], session: &mut Session) -> Result<(), Self::Error> {
            let command = String::from_utf8_lossy(command);
            if !command.contains("termio-agent") {
                // A restricted server, like a device's CLI: a command it does not know is refused.
                self.execs.lock().unwrap().insert(channel, (command.into_owned(), Vec::new()));
                session.channel_failure(channel)?;
                return Ok(());
            }
            session.channel_success(channel)?;
            if !self.agent {
                session.data(channel, &b"TERMIO-AGENT-MISSING\n"[..])?;
                session.eof(channel)?;
                session.close(channel)?;
                return Ok(());
            }
            // The real agent, in process: a shell over QUIC on localhost.
            let shell = if cfg!(windows) { portable_pty::CommandBuilder::new("cmd.exe") } else { portable_pty::CommandBuilder::new("/bin/sh") };
            let agent = termio_agent::serve("127.0.0.1:0".parse().unwrap(), Some(shell)).await.unwrap();
            session.data(channel, format!("Last login: yesterday\n{}\n", agent.rendezvous.line()).into_bytes())?;
            session.eof(channel)?;
            self.agents.lock().unwrap().push(agent.done);
            Ok(())
        }

        async fn subsystem_request(&mut self, channel: ChannelId, name: &str, session: &mut Session) -> Result<(), Self::Error> {
            self.shells.lock().unwrap().retain(|id| *id != channel);
            let stream = self.channels.lock().unwrap().remove(&channel);
            match (name, stream) {
                ("sftp", Some(_)) if self.sftp_limit.is_some_and(|limit| self.sftp_started >= limit) => session.channel_failure(channel)?,
                ("sftp", Some(stream)) => {
                    self.sftp_started += 1;
                    session.channel_success(channel)?;
                    let files = self.files.clone();
                    tokio::spawn(russh_sftp::server::run(stream.into_stream(), SftpServer { files, handles: Default::default(), next: 0 }));
                }
                _ => session.channel_failure(channel)?,
            }
            Ok(())
        }

        /// What a jump host does: pipe the channel to the requested address.
        async fn channel_open_direct_tcpip(
            &mut self,
            channel: Channel<Msg>,
            host: &str,
            port: u32,
            _: &str,
            _: u32,
            reply: server::ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            let Ok(mut socket) = tokio::net::TcpStream::connect((host, port as u16)).await else { return Ok(()) };
            reply.accept().await;
            tokio::spawn(async move {
                let mut stream = channel.into_stream();
                let _ = tokio::io::copy_bidirectional(&mut stream, &mut socket).await;
            });
            Ok(())
        }

        #[allow(clippy::too_many_arguments)]
        async fn pty_request(
            &mut self,
            channel: ChannelId,
            _term: &str,
            columns: u32,
            lines: u32,
            _: u32,
            _: u32,
            _: &[(russh::Pty, u32)],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            self.sizes.lock().unwrap().push((columns, lines));
            session.channel_success(channel)?;
            Ok(())
        }

        async fn shell_request(&mut self, channel: ChannelId, session: &mut Session) -> Result<(), Self::Error> {
            session.data(channel, &b"welcome\r\n"[..])?;
            Ok(())
        }

        async fn window_change_request(&mut self, _: ChannelId, columns: u32, lines: u32, _: u32, _: u32, _: &mut Session) -> Result<(), Self::Error> {
            self.sizes.lock().unwrap().push((columns, lines));
            Ok(())
        }

        async fn data(&mut self, channel: ChannelId, data: &[u8], session: &mut Session) -> Result<(), Self::Error> {
            if let Some((_, input)) = self.execs.lock().unwrap().get_mut(&channel) {
                input.extend_from_slice(data);
                return Ok(());
            }
            if !self.shells.lock().unwrap().contains(&channel) {
                return Ok(());
            }
            if data == b"drop\r" {
                // A link that dies under the shell: no exit status, no channel close.
                session.disconnect(russh::Disconnect::ByApplication, "dropped", "en")?;
                return Ok(());
            }
            if data == b"exit\r" {
                session.exit_status_request(channel, 3)?;
                session.close(channel)?;
                return Ok(());
            }
            let mut reply = b"echo:".to_vec();
            reply.extend_from_slice(data);
            session.data(channel, reply)?;
            Ok(())
        }
    }

    async fn serve() -> (u16, Arc<Mutex<Vec<(u32, u32)>>>, String) {
        serve_with(false).await
    }

    async fn serve_with(agent: bool) -> (u16, Arc<Mutex<Vec<(u32, u32)>>>, String) {
        let (port, sizes, fingerprint, _) = serve_agents(agent).await;
        (port, sizes, fingerprint)
    }

    async fn serve_agents(agent: bool) -> (u16, Arc<Mutex<Vec<(u32, u32)>>>, String, Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>) {
        let sizes = Arc::new(Mutex::new(Vec::new()));
        let agents: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>> = Arc::default();
        let (port, fingerprint) = listen(Echo { sizes: sizes.clone(), shells: Arc::default(), channels: Arc::default(), files: Arc::default(), agent, agents: agents.clone(), sftp_limit: None, sftp_started: 0, execs: Arc::default(), open: Arc::default(), stall: Arc::default() }).await;
        (port, sizes, fingerprint, agents)
    }

    /// A server for the SFTP tests, with `sftp_limit` SFTP channels per connection: its port and
    /// its files.
    async fn serve_files(sftp_limit: Option<usize>) -> (u16, Arc<Mutex<MemoryFs>>) {
        let (port, echo) = serve_echo(sftp_limit).await;
        (port, echo.files)
    }

    /// Like `serve_files`, with the server itself, to look at what it saw.
    async fn serve_echo(sftp_limit: Option<usize>) -> (u16, Echo) {
        let echo = new_echo(sftp_limit);
        let (port, _) = listen(echo.clone()).await;
        (port, echo)
    }

    fn new_echo(sftp_limit: Option<usize>) -> Echo {
        Echo { sizes: Arc::default(), shells: Arc::default(), channels: Arc::default(), files: Arc::default(), agent: false, agents: Arc::default(), sftp_limit, sftp_started: 0, execs: Arc::default(), open: Arc::default(), stall: Arc::default() }
    }

    /// Runs `server` on a free port: the port and the host key's fingerprint.
    async fn listen(echo: Echo) -> (u16, String) {
        listen_offering(echo, Preferred::default()).await
    }

    /// Like `listen`, with the server offering only the algorithms in `preferred`.
    async fn listen_offering(mut echo: Echo, preferred: Preferred) -> (u16, String) {
        let key = crate::keys::load(&crate::keys::generate_ed25519("server").unwrap().0, None).unwrap();
        let fingerprint = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        let config = Arc::new(server::Config { keys: vec![key], preferred, ..Default::default() });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = echo.run_on_socket(config, &listener).await;
        });
        (port, fingerprint)
    }

    struct Answer {
        trust: bool,
        asked: Mutex<Vec<HostKey>>,
    }

    impl Verifier for Answer {
        fn verify(&self, key: HostKey, answer: oneshot::Sender<bool>) {
            self.asked.lock().unwrap().push(key);
            let _ = answer.send(self.trust);
        }
    }

    #[derive(Default)]
    struct Collect {
        output: Mutex<Vec<u8>>,
        statuses: Mutex<Vec<String>>,
        closed: Mutex<Option<Option<String>>>,
        events: AtomicUsize,
        notices: Mutex<Vec<(String, String)>>,
    }

    impl Sink for Collect {
        fn data(&self, bytes: &[u8]) {
            self.output.lock().unwrap().extend_from_slice(bytes);
            self.events.fetch_add(1, Ordering::SeqCst);
        }
        fn closed(&self, reason: Option<String>) {
            *self.closed.lock().unwrap() = Some(reason);
            self.events.fetch_add(1, Ordering::SeqCst);
        }
        fn status(&self, status: &str) {
            self.statuses.lock().unwrap().push(status.to_owned());
        }
        fn notice(&self, kind: &str, detail: &str) {
            self.notices.lock().unwrap().push((kind.to_owned(), detail.to_owned()));
        }
    }

    fn wait_for(what: &str, test: impl Fn() -> bool) {
        wait_up_to(what, Duration::from_secs(5), test)
    }

    fn wait_up_to(what: &str, limit: Duration, test: impl Fn() -> bool) {
        let started = std::time::Instant::now();
        while started.elapsed() < limit {
            if test() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("timed out waiting for {what}");
    }

    fn target(port: u16, password: &str) -> Target {
        Target { host: "127.0.0.1".into(), port, user: "termio".into(), auth: vec![Auth::Password(Zeroizing::new(password.into()))], jump: None, forwards: Vec::new(), monitor: Monitor { enabled: false, ..Monitor::default() } }
    }

    #[test]
    fn a_shell_runs_over_ssh_with_resize_and_exit_status() {
        let (port, sizes, fingerprint) = runtime().block_on(serve());
        let verifier = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
        let sink = Arc::new(Collect::default());
        let shell = SshShell::connect(target(port, "secret"), 100, 30, verifier.clone(), sink.clone());
        wait_for("the welcome", || String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("welcome"));
        assert_eq!(verifier.asked.lock().unwrap()[0].fingerprint, fingerprint, "the caller is shown the server's real key");
        assert_eq!(*sink.statuses.lock().unwrap(), ["connecting", "authenticating", "connected"]);

        shell.write(b"ls").unwrap();
        wait_for("the echo", || String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("echo:ls"));
        shell.resize(120, 40, 0, 0).unwrap();
        wait_for("the resize", || sizes.lock().unwrap().len() == 2);
        assert_eq!(*sizes.lock().unwrap(), [(100, 30), (120, 40)]);

        shell.write(b"exit\r").unwrap();
        wait_for("the close", || sink.closed.lock().unwrap().is_some());
        assert_eq!(*sink.closed.lock().unwrap(), Some(Some("exited with code 3".into())));
    }

    #[test]
    fn a_rejected_host_key_or_wrong_password_ends_the_attempt_with_a_reason() {
        let (port, _, _) = runtime().block_on(serve());
        let distrust = Arc::new(Answer { trust: false, asked: Mutex::new(Vec::new()) });
        let sink = Arc::new(Collect::default());
        let _shell = SshShell::connect(target(port, "secret"), 80, 24, distrust, sink.clone());
        wait_for("the refusal", || sink.closed.lock().unwrap().is_some());
        assert!(sink.closed.lock().unwrap().clone().unwrap().is_some(), "an untrusted server never gets a session");
        assert!(sink.output.lock().unwrap().is_empty());

        let trust = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
        let sink = Arc::new(Collect::default());
        let _shell = SshShell::connect(target(port, "wrong"), 80, 24, trust, sink.clone());
        wait_for("the failure", || sink.closed.lock().unwrap().is_some());
        assert_eq!(*sink.closed.lock().unwrap(), Some(Some("wrong password".into())));
    }

    #[test]
    fn a_jump_host_carries_the_connection() {
        let (jump_port, _, _) = runtime().block_on(serve());
        let (port, _, _) = runtime().block_on(serve());
        let verifier = Arc::new(Answer { trust: true, asked: Mutex::new(Vec::new()) });
        let sink = Arc::new(Collect::default());
        let mut via = target(port, "secret");
        via.jump = Some(Box::new(target(jump_port, "secret")));
        let _shell = SshShell::connect(via, 80, 24, verifier.clone(), sink.clone());
        wait_for("the welcome", || String::from_utf8_lossy(&sink.output.lock().unwrap()).contains("welcome") || sink.closed.lock().unwrap().is_some());
        assert!(sink.closed.lock().unwrap().is_none(), "{:?}", sink.closed.lock().unwrap());
        let asked: Vec<u16> = verifier.asked.lock().unwrap().iter().map(|key| key.port).collect();
        assert_eq!(asked, [jump_port, port], "both servers' keys are checked, jump first");
    }

    include!("ssh_tests.rs");
}
