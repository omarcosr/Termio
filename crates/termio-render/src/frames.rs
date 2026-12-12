//! `TarveFrames`: frames go to `tarve_surface_present` of the Tarve runtime loaded in this process.

use crate::canvas::{Canvas, Rect};
use crate::presenter::{PresentError, Presenter};
use std::sync::OnceLock;
#[cfg(not(test))]
use std::thread::sleep;
use std::time::{Duration, Instant};
#[cfg(test)]
use tests::{now, sleep};

#[cfg(not(test))]
fn now() -> Instant {
    Instant::now()
}

type PresentFn = unsafe extern "C" fn(u64, *const u8, u32, u32, u32, u32) -> i32;

const FORMAT_BGRX: u32 = 3;
/// The UI composes each picture in a frame of its own, so more than this is wasted work.
const MIN_INTERVAL: Duration = Duration::from_millis(8);

fn host_present() -> Option<PresentFn> {
    static PRESENT: OnceLock<Option<PresentFn>> = OnceLock::new();
    *PRESENT.get_or_init(find_host_present)
}

#[cfg(windows)]
fn find_host_present() -> Option<PresentFn> {
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::System::LibraryLoader::GetProcAddress;
    use windows::Win32::System::ProcessStatus::EnumProcessModules;
    use windows::Win32::System::Threading::GetCurrentProcess;
    use windows::core::s;

    let mut modules = vec![HMODULE::default(); 2048];
    let mut needed = 0u32;
    let bytes = (modules.len() * size_of::<HMODULE>()) as u32;
    // SAFETY: the buffer holds `bytes` bytes and `needed` is a valid out pointer.
    unsafe { EnumProcessModules(GetCurrentProcess(), modules.as_mut_ptr(), bytes, &mut needed) }.ok()?;
    let count = (needed as usize / size_of::<HMODULE>()).min(modules.len());
    modules[..count].iter().find_map(|&module| {
        // SAFETY: `module` is a module of this process and the name is NUL-terminated.
        let symbol = unsafe { GetProcAddress(module, s!("tarve_surface_present")) }?;
        // SAFETY: the Tarve runtime exports this symbol with the `PresentFn` signature.
        Some(unsafe { std::mem::transmute::<unsafe extern "system" fn() -> isize, PresentFn>(symbol) })
    })
}

#[cfg(unix)]
fn find_host_present() -> Option<PresentFn> {
    use std::ffi::{c_int, c_void};

    unsafe extern "C" fn visit(info: *mut libc::dl_phdr_info, _size: usize, data: *mut c_void) -> c_int {
        // SAFETY: the loader passes a valid entry; an empty name is the main program.
        let name = unsafe { (*info).dlpi_name };
        let name = if name.is_null() || unsafe { *name } == 0 { std::ptr::null() } else { name };
        // SAFETY: RTLD_NOLOAD only returns objects that are already loaded.
        let object = unsafe { libc::dlopen(name, libc::RTLD_NOLOAD | libc::RTLD_LAZY) };
        if object.is_null() {
            return 0;
        }
        // SAFETY: `object` is a live handle and the name is NUL-terminated.
        let symbol = unsafe { libc::dlsym(object, c"tarve_surface_present".as_ptr()) };
        unsafe { libc::dlclose(object) };
        if symbol.is_null() {
            return 0;
        }
        // SAFETY: `data` is the out pointer `find_host_present` passed.
        unsafe { *(data as *mut *mut c_void) = symbol };
        1
    }

    let mut symbol: *mut c_void = std::ptr::null_mut();
    // SAFETY: `visit` only writes through the pointer to `symbol`, which outlives the call.
    unsafe { libc::dl_iterate_phdr(Some(visit), (&raw mut symbol).cast()) };
    if symbol.is_null() {
        return None;
    }
    // SAFETY: the Tarve runtime exports this symbol with the `PresentFn` signature.
    Some(unsafe { std::mem::transmute::<*mut c_void, PresentFn>(symbol) })
}

pub struct FramesPresenter {
    handle: u64,
    present: PresentFn,
    /// When the last frame went to the UI.
    handed: Option<Instant>,
    /// When the last present returned: the render thread has been painting since, at most.
    returned: Option<Instant>,
}

impl FramesPresenter {
    pub fn new(handle: u64) -> Result<Self, PresentError> {
        let present = host_present()
            .ok_or_else(|| PresentError::Unsupported("tarve_surface_present is not loaded in this process".into()))?;
        Ok(Self { handle, present, handed: None, returned: None })
    }
}

impl Presenter for FramesPresenter {
    fn resize(&mut self, _width: u32, _height: u32) -> Result<(), PresentError> {
        Ok(())
    }

    fn present(&mut self, canvas: &Canvas, _dirty: Option<Rect>) -> Result<(), PresentError> {
        let painted = now();
        // No closer than the interval: a frame painted before its turn waits for it here. Mostly the
        // wait after the frame before has used that time up; not after an idle spell, which that
        // frame could not tell from its painting.
        if let Some(wait) = self.handed.and_then(|handed| MIN_INTERVAL.checked_sub(now() - handed)) {
            sleep(wait);
        }
        let handed = now();
        self.handed = Some(handed);
        // SAFETY: the canvas holds width × height × 4 bytes, which the runtime copies before returning.
        let code = unsafe {
            (self.present)(self.handle, canvas.pixels().as_ptr(), canvas.width(), canvas.height(), canvas.width() * 4, FORMAT_BGRX)
        };
        match code {
            0 => {
                // The wait for the next frame's turn comes before that one is painted, less the time
                // painting this one took, so the next shows the newest output and goes out as soon as
                // it is painted.
                let painting = self.returned.map(|returned| painted - returned);
                if let Some(wait) = painting.and_then(|painting| MIN_INTERVAL.checked_sub(now() - handed + painting)) {
                    sleep(wait);
                }
                self.returned = Some(now());
                Ok(())
            }
            -1 => Err(PresentError::Gone),
            code => Err(PresentError::Backend(format!("tarve_surface_present returned {code}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::{LazyLock, Mutex};

    static START: LazyLock<Instant> = LazyLock::new(Instant::now);

    thread_local! {
        /// The test's clock moves only when something sleeps, so a loaded machine's scheduling delay
        /// never shows in the timings.
        static ELAPSED: Cell<Duration> = const { Cell::new(Duration::ZERO) };
    }

    pub(super) fn now() -> Instant {
        *START + ELAPSED.get()
    }

    pub(super) fn sleep(wait: Duration) {
        ELAPSED.set(ELAPSED.get() + wait);
    }

    static HANDED: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

    unsafe extern "C" fn host(_handle: u64, _pixels: *const u8, _width: u32, _height: u32, _stride: u32, _format: u32) -> i32 {
        HANDED.lock().unwrap().push(now());
        // Copying the frame.
        sleep(MIN_INTERVAL / 8);
        0
    }

    /// Bursts of frames, each taking half the interval to paint, with an idle spell between them.
    #[test]
    fn frames_go_out_as_soon_as_they_are_presented_and_no_closer_than_the_interval() {
        const BURST: usize = 4;
        let mut presenter = FramesPresenter { handle: 1, present: host, handed: None, returned: None };
        let canvas = Canvas::new(4, 4);
        let mut presented = Vec::new();
        for burst in 0..3 {
            if burst > 0 {
                sleep(MIN_INTERVAL * 5);
            }
            for _ in 0..BURST {
                // Painting the frame.
                sleep(MIN_INTERVAL / 2);
                presented.push(now());
                presenter.present(&canvas, None).unwrap();
            }
        }
        let handed = HANDED.lock().unwrap().clone();
        assert_eq!(handed.len(), presented.len());
        for pair in handed.windows(2) {
            let apart = pair[1] - pair[0];
            assert!(apart >= MIN_INTERVAL, "frames went out {apart:?} apart");
        }
        for (handed, presented) in handed.chunks(BURST).zip(presented.chunks(BURST)) {
            // Painted faster than the interval, a burst goes out on it.
            for pair in handed.windows(2) {
                let apart = pair[1] - pair[0];
                assert_eq!(apart, MIN_INTERVAL, "frames of a burst went out further apart than the interval");
            }
            // The second frame is painted before its turn: the first could not tell its painting
            // time from the idle spell before it.
            for index in [0].into_iter().chain(2..BURST) {
                let held = handed[index] - presented[index];
                assert!(held.is_zero(), "frame {index} of a burst reached the UI {held:?} after it was presented");
            }
        }
    }
}
