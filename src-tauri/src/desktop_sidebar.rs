use std::{cell::Cell, fs, io, mem::size_of, path::Path};
use tauri::{AppHandle, LogicalSize, Manager, WebviewWindow};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    UI::{
        Shell::{
            DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, SHAppBarMessage, ABE_LEFT,
            ABE_RIGHT, ABM_ACTIVATE, ABM_NEW, ABM_QUERYPOS, ABM_REMOVE, ABM_SETPOS,
            ABM_WINDOWPOSCHANGED, ABN_FULLSCREENAPP, ABN_POSCHANGED, ABN_STATECHANGE, APPBARDATA,
        },
        WindowsAndMessaging::{
            GetWindowLongPtrW, GetWindowPlacement, GetWindowRect, IsWindowVisible, KillTimer,
            RegisterWindowMessageW, SetForegroundWindow, SetTimer, SetWindowLongPtrW,
            SetWindowPlacement, SetWindowPos, ShowWindow, GWL_EXSTYLE, HWND_BOTTOM, HWND_NOTOPMOST,
            HWND_TOPMOST, SC_MAXIMIZE, SC_MINIMIZE, SC_MOVE, SC_SIZE, SPI_SETWORKAREA,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE,
            SW_SHOWMAXIMIZED, SW_SHOWNOACTIVATE, WINDOWPLACEMENT, WM_ACTIVATE, WM_DISPLAYCHANGE,
            WM_DPICHANGED, WM_ENDSESSION, WM_NCDESTROY, WM_SETTINGCHANGE, WM_SYSCOMMAND, WM_TIMER,
            WM_WINDOWPOSCHANGED, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
        },
    },
};

#[derive(Clone, Copy, Default, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Edge {
    #[default]
    Left,
    Right,
}

#[derive(Clone, Copy, Default, PartialEq, serde::Deserialize, serde::Serialize)]
struct Preference {
    enabled: bool,
    side: Edge,
}

#[derive(Clone, Copy)]
struct Dock {
    hwnd: HWND,
    callback: u32,
    taskbar_created: u32,
    placement: WINDOWPLACEMENT,
    was_visible: bool,
    previous_ex_style: u32,
    side: Edge,
    registered: bool,
    proposal: Option<[i32; 4]>,
    rect: Option<RECT>,
    fullscreen: bool,
    reset_registration: bool,
}

thread_local! {
    // All operations and the subclass run on the Windows GUI thread. Copy the
    // state out before any Win32 call that can reenter the window procedure.
    static DOCK: Cell<Option<Dock>> = const { Cell::new(None) };
}

const SUBCLASS: usize = 1;
const TIMER: usize = 0xbe470;
const WIDTH_DIP: f64 = 360.0;
const PREF_FILE: &str = "desktop-sidebar.json";
const TASKBAR_STYLES: u32 = WS_EX_APPWINDOW | WS_EX_TOOLWINDOW;

fn appbar_data(hwnd: HWND) -> APPBARDATA {
    APPBARDATA {
        cbSize: size_of::<APPBARDATA>() as u32,
        hWnd: hwnd,
        ..Default::default()
    }
}

fn message(hwnd: HWND, code: u32) -> usize {
    unsafe { SHAppBarMessage(code, &mut appbar_data(hwnd)) }
}

fn rect_key(rect: RECT) -> [i32; 4] {
    [rect.left, rect.top, rect.right, rect.bottom]
}

fn strip(mut available: RECT, side: Edge, width: i32) -> RECT {
    let width = width.min((available.right - available.left) / 2);
    match side {
        Edge::Left => available.right = available.left + width,
        Edge::Right => available.left = available.right - width,
    }
    available
}

fn apply_position(dock: Dock, window: &WebviewWindow) -> Result<(), &'static str> {
    let monitor = window.primary_monitor().ok().flatten().ok_or("No primary monitor")?;
    let origin = monitor.position();
    let size = monitor.size();
    let bounds = RECT {
        left: origin.x,
        top: origin.y,
        right: origin.x + size.width as i32,
        bottom: origin.y + size.height as i32,
    };
    let width = (WIDTH_DIP * monitor.scale_factor()).round() as i32;
    let mut data = appbar_data(dock.hwnd);
    if !dock.registered {
        data.uCallbackMessage = dock.callback;
        if unsafe { SHAppBarMessage(ABM_NEW, &mut data) } == 0 {
            return Err("ABM_NEW failed");
        }
        DOCK.set(Some(Dock { registered: true, ..dock }));
    }
    data.uEdge = match dock.side {
        Edge::Left => ABE_LEFT,
        Edge::Right => ABE_RIGHT,
    };
    data.rc = strip(bounds, dock.side, width);
    if unsafe { SHAppBarMessage(ABM_QUERYPOS, &mut data) } == 0 {
        return Err("ABM_QUERYPOS failed");
    }
    // The shell moves the anchor around competing AppBars. Reapply our
    // thickness to that anchor, with an upper bound for small work areas.
    let available = match dock.side {
        Edge::Left => RECT { right: bounds.right, ..data.rc },
        Edge::Right => RECT { left: bounds.left, ..data.rc },
    };
    data.rc = strip(available, dock.side, width);
    let proposal = rect_key(data.rc);
    let final_rect = if dock.proposal == Some(proposal) && dock.registered {
        dock.rect.unwrap_or(data.rc)
    } else {
        // ABM_SETPOS broadcasts ABN_POSCHANGED. Skip an identical proposal on
        // the follow-up to avoid feeding our own notification back to Explorer.
        if unsafe { SHAppBarMessage(ABM_SETPOS, &mut data) } == 0 {
            return Err("ABM_SETPOS failed");
        }
        data.rc
    };
    if final_rect.left < bounds.left || final_rect.right > bounds.right
        || final_rect.top < bounds.top || final_rect.bottom > bounds.bottom
        || final_rect.left >= final_rect.right || final_rect.top >= final_rect.bottom
    {
        return Err("Shell returned an invalid AppBar rectangle");
    }

    if let Some(current) = DOCK.get() {
        DOCK.set(Some(Dock { proposal: Some(proposal), rect: Some(final_rect), ..current }));
    }
    let mut position = RECT::default();
    unsafe {
        if GetWindowRect(dock.hwnd, &mut position) == 0 || rect_key(position) != rect_key(final_rect) {
            if SetWindowPos(
                dock.hwnd, std::ptr::null_mut(), final_rect.left, final_rect.top,
                final_rect.right - final_rect.left, final_rect.bottom - final_rect.top,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            ) == 0 {
                return Err("Could not move the AppBar");
            }
        }
        if IsWindowVisible(dock.hwnd) == 0 {
            set_z_order(dock.hwnd, dock.fullscreen);
            ShowWindow(dock.hwnd, SW_SHOWNOACTIVATE);
        }
    }
    Ok(())
}

fn set_z_order(hwnd: HWND, fullscreen: bool) {
    unsafe {
        SetWindowPos(
            hwnd, if fullscreen { HWND_BOTTOM } else { HWND_TOPMOST },
            0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        );
    }
}

fn queue_layout(hwnd: HWND, delay_ms: u32) {
    unsafe { SetTimer(hwnd, TIMER, delay_ms, None); }
}

fn release(dock: Dock) {
    if dock.registered {
        message(dock.hwnd, ABM_REMOVE);
    }
}

thread_local! {
    static TALK: std::cell::RefCell<Option<WebviewWindow>> = const { std::cell::RefCell::new(None) };
}

fn layout(window: &WebviewWindow) -> Result<(), &'static str> {
    let Some(mut dock) = DOCK.get() else { return Ok(()) };
    if dock.reset_registration {
        // A taskbar restart (also broadcast by Windows for some DPI changes)
        // invalidates the old registration. Release first in case it survived.
        DOCK.set(Some(Dock {
            registered: false, proposal: None, rect: None, reset_registration: false, ..dock
        }));
        release(dock);
        dock = DOCK.get().unwrap_or(dock);
    }
    if let Err(error) = apply_position(dock, window) {
        if let Some(current) = DOCK.get() {
            DOCK.set(Some(Dock { registered: false, proposal: None, rect: None, ..current }));
            release(current);
            unsafe { ShowWindow(current.hwnd, SW_HIDE); }
            queue_layout(current.hwnd, 1000);
        }
        return Err(error);
    }
    Ok(())
}

unsafe extern "system" fn appbar_proc(
    hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, _: usize, _: usize,
) -> LRESULT {
    if let Some(dock) = DOCK.get().filter(|dock| dock.hwnd == hwnd) {
        if msg == dock.callback {
            match wparam as u32 {
                ABN_POSCHANGED | ABN_STATECHANGE => queue_layout(hwnd, 40),
                ABN_FULLSCREENAPP => {
                    let fullscreen = lparam != 0;
                    DOCK.set(Some(Dock { fullscreen, ..dock }));
                    set_z_order(hwnd, fullscreen);
                }
                _ => {}
            }
            return 0;
        }
        if msg == dock.taskbar_created || msg == WM_DISPLAYCHANGE {
            DOCK.set(Some(Dock { reset_registration: true, ..dock }));
            queue_layout(hwnd, 100);
        }
        match msg {
            WM_DPICHANGED => queue_layout(hwnd, 40),
            WM_SETTINGCHANGE if wparam == SPI_SETWORKAREA as usize => queue_layout(hwnd, 40),
            WM_TIMER if wparam == TIMER => {
                KillTimer(hwnd, TIMER);
                if let Some(window) = TALK.with_borrow(Clone::clone) {
                    let _ = layout(&window);
                }
                return 0;
            }
            WM_SYSCOMMAND if matches!(wparam as u32 & 0xfff0, SC_MOVE | SC_SIZE | SC_MINIMIZE | SC_MAXIMIZE) => return 0,
            WM_ACTIVATE if dock.registered => { message(hwnd, ABM_ACTIVATE); }
            WM_WINDOWPOSCHANGED if dock.registered => {
                message(hwnd, ABM_WINDOWPOSCHANGED);
                let mut rect = RECT::default();
                if dock.rect.is_some_and(|target| IsWindowVisible(hwnd) == 0
                    || (GetWindowRect(hwnd, &mut rect) != 0 && rect_key(target) != rect_key(rect))) {
                    queue_layout(hwnd, 40);
                }
            }
            WM_ENDSESSION if wparam != 0 => {
                DOCK.set(Some(Dock { registered: false, ..dock }));
                KillTimer(hwnd, TIMER);
                release(dock);
            }
            WM_NCDESTROY => {
                DOCK.set(None);
                KillTimer(hwnd, TIMER);
                release(dock);
                RemoveWindowSubclass(hwnd, Some(appbar_proc), SUBCLASS);
                TALK.with_borrow_mut(|talk| talk.take());
            }
            _ => {}
        }
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

pub fn is_docked() -> bool {
    DOCK.get().is_some()
}

pub fn focus() {
    if let Some(dock) = DOCK.get() {
        unsafe { SetForegroundWindow(dock.hwnd); }
    }
}

fn attach(window: &WebviewWindow, side: Edge) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(dock) = DOCK.get() {
        if dock.side != side {
            DOCK.set(Some(Dock { side, reset_registration: true, ..dock }));
        }
        return Ok(());
    }
    let hwnd = window.hwnd()?.0;
    let register_message = |name: &str| {
        let name: Vec<u16> = name.encode_utf16().chain([0]).collect();
        unsafe { RegisterWindowMessageW(name.as_ptr()) }
    };
    let callback = register_message("BentoWorkspace.AppBar");
    let taskbar_created = register_message("TaskbarCreated");
    let mut placement = WINDOWPLACEMENT { length: size_of::<WINDOWPLACEMENT>() as u32, ..Default::default() };
    if callback == 0 || taskbar_created == 0 || unsafe { GetWindowPlacement(hwnd, &mut placement) } == 0
        || unsafe { SetWindowSubclass(hwnd, Some(appbar_proc), SUBCLASS, 0) } == 0
    {
        return Err(io::Error::last_os_error().into());
    }

    let was_visible = window.is_visible().unwrap_or(false);
    let previous_ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    DOCK.set(Some(Dock {
        hwnd, callback, taskbar_created, placement, was_visible, previous_ex_style, side, registered: false,
        proposal: None, rect: None, fullscreen: false, reset_registration: false,
    }));
    TALK.with_borrow_mut(|talk| *talk = Some(window.clone()));
    let result = (|| -> tauri::Result<()> {
        window.unminimize()?;
        window.unmaximize()?;
        window.hide()?;
        window.set_decorations(false)?;
        window.set_resizable(false)?;
        window.set_min_size(None::<LogicalSize<f64>>)?;
        // Mark the HWND as a tool window while it's hidden so Explorer keeps
        // it out of the taskbar when it recreates its list of open windows.
        let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
        unsafe { SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ((style & !TASKBAR_STYLES) | WS_EX_TOOLWINDOW) as isize); }
        window.set_skip_taskbar(true)?;
        Ok(())
    })();
    if let Err(error) = result {
        detach(was_visible);
        return Err(error.into());
    }
    Ok(())
}

fn detach(show: bool) {
    let Some(dock) = DOCK.replace(None) else { return };
    unsafe {
        KillTimer(dock.hwnd, TIMER);
        RemoveWindowSubclass(dock.hwnd, Some(appbar_proc), SUBCLASS);
        release(dock);
        ShowWindow(dock.hwnd, SW_HIDE);
        SetWindowPos(
            dock.hwnd, if dock.previous_ex_style & WS_EX_TOPMOST != 0 { HWND_TOPMOST } else { HWND_NOTOPMOST },
            0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        );
    }
    if let Some(window) = TALK.with_borrow_mut(Option::take) {
        let _ = window.set_decorations(true);
        let _ = window.set_resizable(true);
        let _ = window.set_min_size(Some(LogicalSize::new(355.0, 390.0)));
        let style = unsafe { GetWindowLongPtrW(dock.hwnd, GWL_EXSTYLE) } as u32;
        let style = (style & !TASKBAR_STYLES) | (dock.previous_ex_style & TASKBAR_STYLES);
        unsafe { SetWindowLongPtrW(dock.hwnd, GWL_EXSTYLE, style as isize); }
        let _ = window.set_skip_taskbar(false);
        let mut placement = dock.placement;
        placement.showCmd = SW_HIDE as u32;
        unsafe { SetWindowPlacement(dock.hwnd, &placement); }
        if show {
            let _ = window.show();
            if dock.placement.showCmd == SW_SHOWMAXIMIZED as u32 {
                let _ = window.maximize();
            }
        }
    }
}

fn preference(app: &AppHandle) -> Preference {
    app.path().app_config_dir().ok().map_or_else(Preference::default, |dir| load(&dir))
}

fn load(dir: &Path) -> Preference {
    fs::read(dir.join(PREF_FILE)).ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save(app: &AppHandle, next: Preference) -> Result<(), Box<dyn std::error::Error>> {
    write(&app.path().app_config_dir()?, next)
}

fn write(dir: &Path, next: Preference) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(dir)?;
    let pending = dir.join("desktop-sidebar.json.tmp");
    fs::write(&pending, serde_json::to_vec(&next)?)?;
    fs::rename(pending, dir.join(PREF_FILE))?;
    Ok(())
}

fn publish(app: &AppHandle, pref: Preference, request_id: Option<&str>, failed: bool) {
    crate::send_to_service(app, serde_json::json!({
        "type": "desktop-sidebar", "requestId": request_id, "available": true,
        "enabled": pref.enabled, "side": pref.side, "docked": is_docked(),
        "error": failed.then_some("sidebar.changeFailed")
    }));
}

fn restore_dock(app: &AppHandle, pref: Preference) -> Result<(), Box<dyn std::error::Error>> {
    if pref.enabled {
        let window = crate::talk_window(app)?;
        attach(&window, pref.side)?;
        // The timer retries while Explorer is starting up.
        let _ = layout(&window);
    }
    Ok(())
}

pub fn restore(app: &AppHandle) {
    let pref = preference(app);
    let result = restore_dock(app, pref);
    if let Err(error) = &result {
        eprintln!("Desktop sidebar: {error}");
    }
    publish(app, pref, None, result.is_err());
}

pub fn configure(app: &AppHandle, event: serde_json::Value) {
    let Ok(next) = serde_json::from_value::<Preference>(event.clone()) else { return };
    change(app, next, event["requestId"].as_str(), false);
}

fn change(app: &AppHandle, next: Preference, request_id: Option<&str>, closing: bool) {
    let previous = preference(app);
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        if next.enabled {
            let window = crate::talk_window(app)?;
            attach(&window, next.side)?;
            layout(&window)?;
            save(app, next)?;
        } else {
            save(app, next)?;
            detach(!closing);
            if closing {
                if let Some(window) = app.get_webview_window("talk") {
                    crate::hide_talk(&window);
                }
            }
        }
        Ok(())
    })();
    if let Err(error) = &result {
        eprintln!("Desktop sidebar: {error}");
        if next.enabled {
            if previous.enabled {
                let _ = restore_dock(app, previous);
            } else {
                detach(DOCK.get().is_some_and(|dock| dock.was_visible));
            }
        } else if closing {
            // A storage failure must not leave a reservation behind a closed
            // window. The saved preference will be retried on next launch.
            detach(false);
            if let Some(window) = app.get_webview_window("talk") {
                crate::hide_talk(&window);
            }
        }
    }
    publish(app, if result.is_ok() { next } else { previous }, request_id, result.is_err());
}

pub fn close(app: &AppHandle) {
    change(app, Preference { enabled: false, ..preference(app) }, None, true);
}

pub fn shutdown() {
    detach(false);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_respect_the_shell_anchor_and_leave_space_for_normal_windows() {
        let available = RECT { left: 48, top: 32, right: 1920, bottom: 1040 };
        assert_eq!(rect_key(strip(available, Edge::Left, 450)), [48, 32, 498, 1040]);
        assert_eq!(rect_key(strip(available, Edge::Right, 450)), [1470, 32, 1920, 1040]);
        let narrow = RECT { left: 240, right: 720, ..available };
        assert_eq!(rect_key(strip(narrow, Edge::Right, 540)), [480, 32, 720, 1040]);
    }

    #[test]
    fn preference_defaults_to_off_on_the_left_and_replaces_saved_values() {
        let suffix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("bento-sidebar-test-{}-{suffix}", std::process::id()));
        let default = load(&dir);
        assert!(!default.enabled && default.side == Edge::Left);
        write(&dir, Preference { enabled: true, side: Edge::Right }).unwrap();
        let enabled = load(&dir);
        assert!(enabled.enabled && enabled.side == Edge::Right);
        write(&dir, Preference { enabled: false, ..enabled }).unwrap();
        let disabled = load(&dir);
        assert!(!disabled.enabled && disabled.side == Edge::Right);
        fs::remove_file(dir.join(PREF_FILE)).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
