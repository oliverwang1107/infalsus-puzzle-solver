//! In Falsus 製卡最佳化：桌面版（Rust 原生視窗＋系統內建 WebView2）。
//! - 介面就是 infalsus_solver.html（編譯時內嵌），用自訂協定載入。存檔是 %LOCALAPPDATA%\InFalsusSolver\save.json（見 store.rs）。
//! - 求解：網頁把攤平後的問題用 IPC 丟給本程式；本程式再以 `--solve` 模式啟動自己（子行程，用滿所有 CPU 核心）
//!   跑 `infalsus_solver::solve_native`，把每行輸出（I＝改進、D＝結束）送回網頁。按「停止」就是把子行程殺掉。
#![windows_subsystem = "windows"]

mod store;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use tao::dpi::LogicalSize;
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{Icon, WindowBuilder};
use wry::http::Response;
use wry::{WebContext, WebViewBuilder};

const HTML: &str = include_str!("../../infalsus_solver.html");

enum Ev {
    /// (求解編號, 腳本)：在網頁裡執行
    Script(String),
    /// 網頁說：關閉前該存的都送過來了
    Flushed,
}

/// 把存檔塞進網頁：<script type="application/json">。內容裡的「<」改寫成 JSON 的跳脫寫法（反斜線 u003c，
/// JSON 裡「<」只會出現在字串中，意思一樣），才不會被當成結束標籤
fn page_with_save(dir: Option<&std::path::Path>) -> String {
    let Some(dir) = dir else { return HTML.to_string() };
    let (status, note, text) = match store::load(dir) {
        store::Loaded::None => return HTML.to_string(),
        store::Loaded::Ok(t) => ("ok", String::new(), t),
        store::Loaded::Recovered { text, from } => ("recovered", from, text),
        store::Loaded::Broken(why) => ("broken", why, String::new()),
    };
    let attr = note.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;");
    let tag = format!(r#"<script type="application/json" id="native-save" data-status="{}" data-note="{}">{}</script>"#, status, attr, text.replace('<', r"\u003c"));
    HTML.replacen(SAVE_SLOT, &tag, 1)
}
const SAVE_SLOT: &str = "<!--native-save-->";

type Children = Arc<Mutex<HashMap<u64, Child>>>;

/// 子行程模式：`InFalsusSolver --solve <輸入檔> <執行緒數> <時間上限毫秒>`，輸出格式同 solver_native
fn solve_mode(args: &[String]) -> ! {
    let mut buf = Vec::new();
    std::fs::File::open(&args[2]).and_then(|mut f| f.read_to_end(&mut buf)).unwrap_or_else(|_| std::process::exit(2));
    let threads: usize = args[3].parse().unwrap_or(1);
    let limit: f64 = args[4].parse().unwrap_or(60000.0);
    let ni = u32::from_le_bytes(buf[0..4].try_into().unwrap()) as usize;
    let nf = u32::from_le_bytes(buf[4..8].try_into().unwrap()) as usize;
    let ints: Vec<i32> = buf[8..8 + ni * 4].chunks_exact(4).map(|c| i32::from_le_bytes(c.try_into().unwrap())).collect();
    let fls: Vec<f64> = buf[8 + ni * 4..8 + ni * 4 + nf * 8].chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect();
    let r = infalsus_solver::solve_native(&ints, &fls, threads, limit, true);
    let list: Vec<String> = r.best.as_ref().map(|b| b.iter().map(|&(p, e)| format!("{}:{}", p, e)).collect()).unwrap_or_default();
    let out = format!(
        "D {} {} {} {} {} {} {} {} {} | {}\n",
        r.best_val, r.nodes, if r.stop { 1 } else { 0 }, r.st[0], r.st[1], r.st[2], r.st[3], r.st[4], r.st[5], list.join(",")
    );
    let _ = std::io::stdout().write_all(out.as_bytes());
    let _ = std::io::stdout().flush();
    std::process::exit(0);
}

fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

fn start_solve(id: u64, threads: u64, limit: f64, data: &str, children: &Children, proxy: &EventLoopProxy<Ev>) {
    let say = |code: &str| { let _ = proxy.send_event(Ev::Script(code.to_string())); };
    let bytes = match base64::engine::general_purpose::STANDARD.decode(data) {
        Ok(b) => b,
        Err(_) => { say(&format!("window.__desk&&__desk.end({},1,\"資料解碼失敗\")", id)); return; }
    };
    let file = std::env::temp_dir().join(format!("infalsus-{}-{}.bin", std::process::id(), id));
    if std::fs::write(&file, &bytes).is_err() { say(&format!("window.__desk&&__desk.end({},1,\"寫入暫存檔失敗\")", id)); return; }
    let exe = match std::env::current_exe() { Ok(e) => e, Err(_) => { say(&format!("window.__desk&&__desk.end({},1,\"找不到自己的執行檔\")", id)); return; } };
    let mut cmd = Command::new(exe);
    cmd.arg("--solve").arg(&file).arg(threads.to_string()).arg(format!("{}", limit));
    run_child(id, cmd, file, children, proxy);
}

/// 編組搜尋（原生版）：主程式旁邊的 InFalsusDeck.exe（有 NVIDIA 顯卡用 GPU，沒有用 CPU 多執行緒）。
/// data＝DeckOpt.nativeInput 產生的純文字；輸出一樣一行一行送回網頁（__desk.line／end），按「停止」一樣用 stop 殺掉
fn start_deck(id: u64, limit: f64, mode: &str, threads: u64, seed: u64, data: &str, children: &Children, proxy: &EventLoopProxy<Ev>) {
    let say = |code: &str| { let _ = proxy.send_event(Ev::Script(code.to_string())); };
    let helper = std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join("InFalsusDeck.exe")));
    let helper = match helper { Some(h) if h.exists() => h, _ => { say(&format!("window.__desk&&__desk.end({},1,\"找不到 InFalsusDeck.exe\")", id)); return; } };
    let file = std::env::temp_dir().join(format!("infalsus-deck-{}-{}.txt", std::process::id(), id));
    if std::fs::write(&file, data.as_bytes()).is_err() { say(&format!("window.__desk&&__desk.end({},1,\"寫入暫存檔失敗\")", id)); return; }
    let mode = if mode == "cpu" || mode == "gpu" { mode } else { "auto" };
    let mut cmd = Command::new(helper);
    cmd.arg(&file).arg(format!("{}", limit)).arg(mode).arg(threads.to_string()).arg(seed.to_string()).arg("24");
    run_child(id, cmd, file, children, proxy);
}

fn run_child(id: u64, mut cmd: Command, file: std::path::PathBuf, children: &Children, proxy: &EventLoopProxy<Ev>) {
    let say = |code: &str| { let _ = proxy.send_event(Ev::Script(code.to_string())); };
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; cmd.creation_flags(0x0800_0000); } // CREATE_NO_WINDOW：輔助程式不要跳出主控台視窗
    let mut child = match cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn() {
        Ok(c) => c,
        Err(e) => { let _ = std::fs::remove_file(&file); say(&format!("window.__desk&&__desk.end({},1,{})", id, js_str(&e.to_string()))); return; }
    };
    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    children.lock().unwrap().insert(id, child);
    let children = children.clone();
    let proxy = proxy.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = proxy.send_event(Ev::Script(format!("window.__desk&&__desk.line({},{})", id, js_str(&line))));
        }
        let mut err = String::new();
        let _ = stderr.read_to_string(&mut err);
        let code = match children.lock().unwrap().remove(&id) {
            Some(mut c) => c.wait().ok().and_then(|s| s.code()).unwrap_or(-1),
            None => -2, // 已被「停止」殺掉
        };
        let _ = std::fs::remove_file(&file);
        let _ = proxy.send_event(Ev::Script(format!("window.__desk&&__desk.end({},{},{})", id, code, js_str(err.trim()))));
    });
}

/// 測試版：編譯時設 `INFALSUS_FLAVOR=test`。和正式版用不同的存檔資料夾、單一視窗鎖、視窗標題，
/// 兩個可以同時開，測試版碰不到正式版的存檔（使用者用「匯入檔案」把備份帶進測試版試用）。
const fn is_test(v: Option<&str>) -> bool {
    match v {
        Some(s) => {
            let b = s.as_bytes();
            b.len() == 4 && b[0] == b't' && b[1] == b'e' && b[2] == b's' && b[3] == b't'
        }
        None => false,
    }
}
const TEST: bool = is_test(option_env!("INFALSUS_FLAVOR"));
const TITLE: &str = if TEST { "In Falsus 製卡最佳化（測試版）" } else { "In Falsus 製卡最佳化" };
const DATA_DIR: &str = if TEST { "InFalsusSolver-test" } else { "InFalsusSolver" };
const MUTEX: &str = if TEST { "Local\\InFalsusSolver-test-single-window" } else { "Local\\InFalsusSolver-single-window" };

/// 只准開一個視窗：兩個視窗共用同一份存檔，各自把整份狀態寫回去，後存的會蓋掉先存的。
#[cfg(windows)]
mod single {
    use std::ffi::c_void;
    use std::time::{Duration, Instant};

    type Handle = *mut c_void;
    const ERROR_ALREADY_EXISTS: u32 = 183;
    const SW_RESTORE: i32 = 9;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateMutexW(attributes: *const c_void, initial_owner: i32, name: *const u16) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetLastError() -> u32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(class: *const u16, title: *const u16) -> Handle;
        fn IsIconic(window: Handle) -> i32;
        fn ShowWindow(window: Handle, command: i32) -> i32;
        fn SetForegroundWindow(window: Handle) -> i32;
        fn MessageBoxW(window: Handle, text: *const u16, caption: *const u16, kind: u32) -> i32;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// 回傳＝這次要照常開啟。已經開著就把那個視窗叫到前面、回傳 false。
    /// 鎖是一個具名 mutex，拿到的 handle 故意不關：程式結束（含當掉）時系統自己收走。
    pub fn claim(title: &str, mutex: &str) -> bool {
        let name = wide(mutex);
        let title_w = wide(title);
        let start = Instant::now();
        loop {
            // SAFETY: 字串都以 0 結尾，呼叫期間還活著
            unsafe {
                let mutex = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
                if mutex.is_null() || GetLastError() != ERROR_ALREADY_EXISTS {
                    return true; // 建不出 mutex 時寧可照開
                }
                CloseHandle(mutex); // 自己這份要放掉，不然前一個結束後鎖還在
                let window = FindWindowW(std::ptr::null(), title_w.as_ptr());
                if !window.is_null() {
                    if IsIconic(window) != 0 {
                        ShowWindow(window, SW_RESTORE);
                    }
                    SetForegroundWindow(window);
                    return false;
                }
            }
            // 鎖還在但找不到視窗：前一個剛啟動還沒開出視窗，或剛關掉還沒結束完 → 等一下再看
            if start.elapsed() > Duration::from_secs(15) {
                let text = wide("上一個視窗還沒結束（正在啟動或關閉中）。\n請等幾秒再開一次。");
                // SAFETY: 同上
                unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title_w.as_ptr(), 0x40) };
                return false;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // 求解子行程要在單一視窗檢查之前分出去（它就是自己再開一次）
    if args.len() >= 5 && args[1] == "--solve" { solve_mode(&args); }
    // 測試版可以用環境變數 INFALSUS_DATA_DIR 把存檔放到別的資料夾（量測、自動化測試用；正式版不認這個變數）。
    // 這種「量測用」的視窗標題另外標出來，也不搶單一視窗鎖（使用者同時開測試版也不會被它擋住）
    let override_dir = if TEST { std::env::var_os("INFALSUS_DATA_DIR").map(std::path::PathBuf::from) } else { None };
    let title = if override_dir.is_some() { format!("{}・量測用", TITLE) } else { TITLE.to_string() };
    #[cfg(windows)]
    if override_dir.is_none() && !single::claim(TITLE, MUTEX) { return; }

    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    let event_loop = EventLoopBuilder::<Ev>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = WindowBuilder::new()
        .with_title(&title)
        .with_window_icon(Icon::from_rgba(include_bytes!("../icon_64.rgba").to_vec(), 64, 64).ok())
        .with_inner_size(LogicalSize::new(1400.0, 900.0))
        .build(&event_loop)
        .expect("建立視窗失敗");

    let data_dir = override_dir.or_else(|| std::env::var_os("LOCALAPPDATA").map(|p| std::path::PathBuf::from(p).join(DATA_DIR)));
    if let Some(d) = &data_dir {
        store::backup_on_start(d);
    }
    let writer = data_dir.clone().map(|d| {
        let ack = proxy.clone();
        store::spawn_writer(d, move |seq, r| {
            let (ok, why) = match r { Ok(()) => (true, String::new()), Err(e) => (false, e) };
            let _ = ack.send_event(Ev::Script(format!("window.__desk&&__desk.saved({},{},{})", seq, ok, js_str(&why))));
        })
    });
    // 網頁裡沒有放存檔的位置（舊的 html）就不能用原生存檔，免得每次開都當成第一次
    let native_save = writer.is_some() && HTML.contains(SAVE_SLOT);
    let page_dir = if native_save { data_dir.clone() } else { None };
    let ipc_writer = writer.clone();
    let mut ctx = WebContext::new(data_dir);
    let children: Children = Arc::new(Mutex::new(HashMap::new()));
    let ipc_children = children.clone();
    let ipc_proxy = proxy.clone();

    let init = format!("window.__DESKTOP={{cores:{},test:{},save:{}}};", cores, TEST, native_save);
    let webview = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_initialization_script(&init)
        .with_custom_protocol("app".into(), move |_id, req| {
            // 每次載入都重新讀存檔（重新整理畫面也拿到最新的）；其他路徑（favicon 之類）不用
            let body = if req.uri().path() == "/" { page_with_save(page_dir.as_deref()) } else { String::new() };
            Response::builder().header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store")
                .body(body.into_bytes()).unwrap().map(Into::into)
        })
        .with_url("http://app.localhost/")
        .with_ipc_handler(move |req| {
            let v: serde_json::Value = match serde_json::from_str(req.body()) { Ok(v) => v, Err(_) => return };
            let id = v["id"].as_u64().unwrap_or(0);
            match v["t"].as_str() {
                Some("solve") => start_solve(id, v["threads"].as_u64().unwrap_or(cores as u64).max(1), v["limit"].as_f64().unwrap_or(60000.0), v["data"].as_str().unwrap_or(""), &ipc_children, &ipc_proxy),
                Some("deck") => start_deck(id, v["limit"].as_f64().unwrap_or(4000.0), v["mode"].as_str().unwrap_or("auto"), v["threads"].as_u64().unwrap_or(cores as u64).max(1), v["seed"].as_u64().unwrap_or(1), v["data"].as_str().unwrap_or(""), &ipc_children, &ipc_proxy),
                Some("save") => { if let (Some(w), Some(text)) = (&ipc_writer, v["data"].as_str()) { let _ = w.send(store::Msg::Save(id, text.to_string())); } }
                Some("flushed") => { let _ = ipc_proxy.send_event(Ev::Flushed); }
                Some("stop") => { if let Some(mut c) = ipc_children.lock().unwrap().remove(&id) { let _ = c.kill(); let _ = c.wait(); } }
                _ => {}
            }
        })
        .build(&window)
        .expect("建立網頁視窗失敗（需要 Windows 內建的 WebView2）");

    // 按 X：先請網頁把還沒送出的修改存過來，寫完才結束。網頁沒回應就最多等這麼久
    let mut closing: Option<Instant> = None;
    let mut quit = false;
    event_loop.run(move |event, _, flow| {
        if quit { *flow = ControlFlow::Exit; return; }
        match event {
            Event::UserEvent(Ev::Script(js)) => { let _ = webview.evaluate_script(&js); }
            Event::UserEvent(Ev::Flushed) => quit = closing.is_some(),
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => quit = closing.is_some_and(|t| Instant::now() >= t),
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                for (_, mut c) in children.lock().unwrap().drain() { let _ = c.kill(); }
                if closing.is_some() || !native_save {
                    quit = true; // 按第二次 X：不再等網頁
                } else {
                    closing = Some(Instant::now() + Duration::from_secs(3));
                    let _ = webview.evaluate_script("if(window.__flushSave){__flushSave()}else{window.ipc.postMessage(JSON.stringify({t:'flushed'}))}");
                }
            }
            _ => {}
        }
        if quit {
            if let Some(w) = &writer {
                let (done, wait) = mpsc::channel();
                if w.send(store::Msg::Flush(done)).is_ok() {
                    let _ = wait.recv_timeout(Duration::from_secs(10)); // 排隊中的寫完再結束
                }
            }
            *flow = ControlFlow::Exit;
        } else {
            *flow = match closing { Some(t) => ControlFlow::WaitUntil(t), None => ControlFlow::Wait };
        }
    });
}
