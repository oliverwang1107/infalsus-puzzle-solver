//! 桌面版自己的存檔：資料夾裡的 `save.json`。
//!
//! 為什麼不用 WebView2 的 localStorage：它寫進磁碟的時間由 WebView2 決定，實測改 8 次、再閒置 45 秒，
//! 磁碟上還只有第 1 次（正常關閉視窗才會補寫）。關機或當掉就掉資料，2026-11-26 真的掉過。
//!
//! - 寫法：先寫 `save.json.tmp`、確定落到磁碟，再改名蓋掉 `save.json`，寫到一半中斷也不會弄壞原本的檔。
//! - 備份：每次啟動把當時的存檔另存一份到 `save-backups\`（內容沒變就不重複存，留最新 10 份）；
//!   使用中每隔 10 分鐘以上，覆蓋前把上一版留成 `save.prev.json`。
//! - 讀不出來時改用最新的可用備份，壞掉的檔改名留著；一份可用的都沒有就回報 Broken，網頁端不會再寫任何東西。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const FILE: &str = "save.json";
const TMP: &str = "save.json.tmp";
const PREV: &str = "save.prev.json";
const BACKUPS: &str = "save-backups";
const KEEP: usize = 10;
const PREV_EVERY: Duration = Duration::from_secs(600);

#[derive(Debug, PartialEq)]
pub enum Loaded {
    /// 還沒有任何存檔（第一次用這個版本：網頁端沿用 localStorage 的舊資料）
    None,
    Ok(String),
    /// 主存檔讀不出來，改用備份。from＝用了哪一份
    Recovered { text: String, from: String },
    /// 有存檔但讀不出來、也沒有可用的備份：什麼都不能寫
    Broken(String),
}

fn valid(text: &str) -> bool {
    matches!(serde_json::from_str::<serde_json::Value>(text), Ok(serde_json::Value::Object(_)))
}

fn read_valid(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().filter(|t| valid(t))
}

fn stamp() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

/// 啟動備份，新的在前（檔名是時間，字串排序就是時間順序）
fn start_backups(dir: &Path) -> Vec<PathBuf> {
    let mut list: Vec<PathBuf> = fs::read_dir(dir.join(BACKUPS))
        .map(|it| it.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect())
        .unwrap_or_default();
    list.sort();
    list.reverse();
    list
}

/// 所有備份，最後修改時間新的在前
fn candidates(dir: &Path) -> Vec<PathBuf> {
    let mut list = start_backups(dir);
    let prev = dir.join(PREV);
    if prev.exists() {
        list.push(prev);
    }
    list.sort_by_key(|p| std::cmp::Reverse(fs::metadata(p).and_then(|m| m.modified()).unwrap_or(UNIX_EPOCH)));
    list
}

pub fn load(dir: &Path) -> Loaded {
    let main = dir.join(FILE);
    let problem = match fs::read(&main) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(text) if valid(&text) => return Loaded::Ok(text),
            _ => Some("save.json 的內容不完整或壞掉了".to_string()),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        // 讀不到（被鎖住、沒有權限）：不能當成沒有存檔，也不能拿舊備份蓋上去
        Err(e) => return Loaded::Broken(format!("讀不到 save.json：{}", e)),
    };
    for path in candidates(dir) {
        if let Some(text) = read_valid(&path) {
            if problem.is_some() {
                // 壞掉的那份改名留著；改不了名就什麼都不要動
                if let Err(e) = fs::rename(&main, dir.join(format!("save.corrupt-{}.json", stamp()))) {
                    return Loaded::Broken(format!("save.json 壞掉了，而且搬不走：{}", e));
                }
            }
            let from = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            return Loaded::Recovered { text, from };
        }
    }
    match problem {
        None => Loaded::None,
        Some(p) => Loaded::Broken(p),
    }
}

/// 啟動時呼叫一次：把目前的存檔另存一份（和最新那份備份一樣就略過），只留最新 KEEP 份
pub fn backup_on_start(dir: &Path) {
    let Some(text) = read_valid(&dir.join(FILE)) else { return };
    let existing = start_backups(dir);
    if existing.first().and_then(|p| fs::read_to_string(p).ok()).as_deref() == Some(text.as_str()) {
        return;
    }
    let folder = dir.join(BACKUPS);
    if fs::create_dir_all(&folder).is_err() || write_atomic(&folder.join(format!("start-{:015}.json", stamp())), &folder.join(TMP), &text).is_err() {
        return;
    }
    for old in start_backups(dir).into_iter().skip(KEEP) {
        let _ = fs::remove_file(old);
    }
}

fn write_atomic(target: &Path, tmp: &Path, text: &str) -> Result<(), String> {
    let mut f = fs::File::create(tmp).map_err(|e| format!("建不了暫存檔：{}", e))?;
    f.write_all(text.as_bytes()).and_then(|_| f.sync_all()).map_err(|e| format!("寫不進磁碟：{}", e))?;
    drop(f);
    // 防毒軟體之類偶爾會短暫鎖住目標檔：多試幾次
    let mut last = String::new();
    for _ in 0..10 {
        match fs::rename(tmp, target) {
            Ok(()) => return Ok(()),
            Err(e) => last = e.to_string(),
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(format!("換不掉舊存檔：{}", last))
}

pub fn write(dir: &Path, text: &str) -> Result<(), String> {
    if !valid(text) {
        return Err("要存的內容不是完整的資料，沒有寫入".to_string());
    }
    fs::create_dir_all(dir).map_err(|e| format!("建不了資料夾：{}", e))?;
    let main = dir.join(FILE);
    let prev = dir.join(PREV);
    let prev_old = fs::metadata(&prev).and_then(|m| m.modified()).map(|t| t.elapsed().map(|d| d >= PREV_EVERY).unwrap_or(false)).unwrap_or(true);
    if prev_old {
        if let Some(old) = read_valid(&main) {
            // 用寫的而不是 fs::copy：copy 會沿用原檔的修改時間，下次就算不出隔了多久
            let _ = write_atomic(&prev, &dir.join("save.prev.tmp"), &old);
        }
    }
    write_atomic(&main, &dir.join(TMP), text)
}

pub enum Msg {
    /// (序號, 內容)
    Save(u64, String),
    /// 之前排的都寫完了就回一聲
    Flush(mpsc::Sender<()>),
}

/// 寫檔放在另一條執行緒（不卡畫面）。排隊中有好幾份時只寫最新的那份；done(序號, 結果)
pub fn spawn_writer(dir: PathBuf, done: impl Fn(u64, Result<(), String>) + Send + 'static) -> mpsc::Sender<Msg> {
    let (tx, rx) = mpsc::channel::<Msg>();
    std::thread::spawn(move || {
        while let Ok(first) = rx.recv() {
            let mut latest = None;
            let mut flushes = Vec::new();
            let mut next = Some(first);
            while let Some(m) = next {
                match m {
                    Msg::Save(seq, text) => latest = Some((seq, text)),
                    Msg::Flush(f) => flushes.push(f),
                }
                next = rx.try_recv().ok();
            }
            if let Some((seq, text)) = latest {
                done(seq, write(&dir, &text));
            }
            for f in flushes {
                let _ = f.send(());
            }
        }
    });
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("infalsus-store-test-{}-{}-{}", name, std::process::id(), stamp()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn doc(n: u32) -> String {
        format!("{{\"n\":{},\"text\":\"中文 <script></script>\"}}", n)
    }

    #[test]
    fn first_run_then_write_then_load() {
        let d = temp("basic");
        assert_eq!(load(&d), Loaded::None);
        write(&d, &doc(1)).unwrap();
        assert_eq!(load(&d), Loaded::Ok(doc(1)));
        write(&d, &doc(2)).unwrap();
        assert_eq!(load(&d), Loaded::Ok(doc(2)));
        assert!(!d.join(TMP).exists());
        // 第一次覆蓋時留下上一版；10 分鐘內不再更新它
        assert_eq!(fs::read_to_string(d.join(PREV)).unwrap(), doc(1));
        write(&d, &doc(3)).unwrap();
        assert_eq!(fs::read_to_string(d.join(PREV)).unwrap(), doc(1));
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn refuses_to_write_incomplete_data() {
        let d = temp("refuse");
        write(&d, &doc(1)).unwrap();
        for bad in ["", "{\"n\":", "[1,2]", "null"] {
            assert!(write(&d, bad).is_err(), "{:?}", bad);
        }
        assert_eq!(load(&d), Loaded::Ok(doc(1)));
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn leftover_tmp_from_an_interrupted_write_is_ignored() {
        let d = temp("tmp");
        write(&d, &doc(1)).unwrap();
        fs::write(d.join(TMP), "{\"n\":2,\"te").unwrap();
        assert_eq!(load(&d), Loaded::Ok(doc(1)));
        write(&d, &doc(3)).unwrap();
        assert_eq!(load(&d), Loaded::Ok(doc(3)));
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn corrupt_main_file_uses_newest_backup_and_keeps_the_bad_one() {
        let d = temp("corrupt");
        write(&d, &doc(1)).unwrap();
        backup_on_start(&d);
        std::thread::sleep(Duration::from_millis(30));
        write(&d, &doc(2)).unwrap(); // save.prev.json＝1
        std::thread::sleep(Duration::from_millis(30));
        backup_on_start(&d); // 最新的備份＝2
        fs::write(d.join(FILE), [0u8, 159, 146, 150]).unwrap();
        match load(&d) {
            Loaded::Recovered { text, .. } => assert_eq!(text, doc(2)),
            other => panic!("{:?}", other),
        }
        let kept = fs::read_dir(&d).unwrap().filter_map(Result::ok).filter(|e| e.file_name().to_string_lossy().starts_with("save.corrupt-")).count();
        assert_eq!(kept, 1);
        // 主檔被搬走、還沒寫新的：重新整理畫面仍然拿到備份，不會當成第一次使用
        assert!(matches!(load(&d), Loaded::Recovered { .. }));
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn corrupt_without_any_backup_is_broken_and_untouched() {
        let d = temp("broken");
        fs::write(d.join(FILE), "{\"half").unwrap();
        assert!(matches!(load(&d), Loaded::Broken(_)));
        assert_eq!(fs::read_to_string(d.join(FILE)).unwrap(), "{\"half");
        backup_on_start(&d);
        assert!(!d.join(BACKUPS).exists());
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn start_backups_skip_duplicates_and_keep_ten() {
        let d = temp("prune");
        for n in 0..14 {
            write(&d, &doc(n)).unwrap();
            backup_on_start(&d);
            backup_on_start(&d);
            std::thread::sleep(Duration::from_millis(3));
        }
        let list = start_backups(&d);
        assert_eq!(list.len(), KEEP);
        assert_eq!(fs::read_to_string(&list[0]).unwrap(), doc(13));
        assert_eq!(fs::read_to_string(&list[KEEP - 1]).unwrap(), doc(4));
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn writer_thread_writes_the_latest_and_flush_waits_for_it() {
        let d = temp("writer");
        let (ack_tx, ack_rx) = mpsc::channel();
        let w = spawn_writer(d.clone(), move |seq, r| ack_tx.send((seq, r)).unwrap());
        let big = "x".repeat(3_000_000);
        for n in 1..=20u64 {
            w.send(Msg::Save(n, format!("{{\"n\":{},\"big\":\"{}\"}}", n, big))).unwrap();
        }
        let (f, done) = mpsc::channel();
        w.send(Msg::Flush(f)).unwrap();
        done.recv_timeout(Duration::from_secs(30)).unwrap();
        match load(&d) {
            Loaded::Ok(t) => assert!(t.starts_with("{\"n\":20,")),
            other => panic!("{:?}", other),
        }
        let acks: Vec<(u64, Result<(), String>)> = ack_rx.try_iter().collect();
        assert_eq!(acks.last().unwrap().0, 20);
        assert!(acks.iter().all(|a| a.1.is_ok()));
        fs::remove_dir_all(d).unwrap();
    }
}
