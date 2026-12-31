//! dexmgr — fast, zero-dependency Rust backend for the DexManager KernelSU module.
//!
//! Replaces POSIX sh overhead for package validation, ART dump parsing, per-package
//! atomic locking, history/config persistence, and compilation orchestration.
//! Note: Android's own `dex2oat` compiler inside the ART APEX is already native C++;
//! this binary speeds up everything *around* invoking `cmd package compile` / `pm art`.

use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const STATE_DIR: &str = "/data/adb/dexmanager";

fn valid_package(pkg: &str) -> bool {
    if pkg.is_empty() || pkg.len() > 255 || pkg.starts_with('.') || pkg.ends_with('.') {
        return false;
    }
    if pkg.contains("..") {
        return false;
    }
    pkg.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_')
}

fn valid_filter(mode: &str) -> bool {
    matches!(
        mode,
        "speed-profile" | "speed" | "verify" | "space" | "space-profile" | "extract" | "quicken" | "everything"
    )
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' | '\r' => out.push(' '),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn run_cmd(bin: &str, args: &[&str]) -> (i32, String) {
    match Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .output()
    {
        Ok(output) => {
            let code = output.status.code().unwrap_or(-1);
            let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
            let err = String::from_utf8_lossy(&output.stderr);
            if !err.trim().is_empty() {
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                text.push_str(&err);
            }
            (code, text)
        }
        Err(e) => (-1, e.to_string()),
    }
}

fn get_prop(name: &str) -> String {
    run_cmd("getprop", &[name]).1.trim().to_string()
}

fn get_sdk() -> u32 {
    get_prop("ro.build.version.sdk").parse().unwrap_or(0)
}

fn extract_kv(line: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=");
    let start = line.find(&needle)? + needle.len();
    let rest = &line[start..];
    let val: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    if val.is_empty() { None } else { Some(val) }
}

fn extract_size_kb(raw: &str, ext: &str) -> String {
    let needle = format!(".{ext}");
    for line in raw.lines() {
        if let Some(pos) = line.find(&needle) {
            let tail = &line[pos + needle.len()..];
            let digits: String = tail
                .chars()
                .skip_while(|c| !c.is_ascii_digit())
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if !digits.is_empty() {
                return digits;
            }
        }
    }
    String::new()
}

struct DexoptInfo {
    status: String,
    reason: String,
    art_kb: String,
    odex_kb: String,
    vdex_kb: String,
    version_name: String,
    version_code: String,
    last_update: String,
    source: String,
}

fn query_raw(pkg: &str) -> (String, String) {
    let sdk = get_sdk();
    if sdk >= 34 {
        let (_, out) = run_cmd("pm", &["art", "dump", pkg]);
        if out.contains("status=") {
            return ("pm_art_dump".into(), out);
        }
    }
    let (_, out) = run_cmd("dumpsys", &["package", pkg]);
    ("dumpsys_package".into(), out)
}

fn parse_info(pkg: &str) -> DexoptInfo {
    let (source, raw) = query_raw(pkg);
    let mut status = "unknown".to_string();
    let mut reason = "unknown".to_string();
    for line in raw.lines() {
        if line.contains("status=") {
            if let Some(s) = extract_kv(line, "status") {
                status = s;
            }
            if let Some(r) = extract_kv(line, "reason") {
                reason = r;
            }
            break;
        }
    }

    let pkg_dump = if source == "pm_art_dump" {
        run_cmd("dumpsys", &["package", pkg]).1
    } else {
        raw.clone()
    };

    let mut version_name = String::new();
    let mut version_code = String::new();
    let mut last_update = String::new();
    for line in pkg_dump.lines().take(120) {
        if version_name.is_empty() {
            if let Some(v) = extract_kv(line, "versionName") {
                version_name = v;
            }
        }
        if version_code.is_empty() {
            if let Some(v) = extract_kv(line, "versionCode") {
                version_code = v;
            }
        }
        if last_update.is_empty() {
            if let Some(idx) = line.find("lastUpdateTime=") {
                last_update = line[idx + 15..].trim().to_string();
            }
        }
    }

    DexoptInfo {
        status,
        reason,
        art_kb: extract_size_kb(&raw, "art"),
        odex_kb: extract_size_kb(&raw, "odex"),
        vdex_kb: extract_size_kb(&raw, "vdex"),
        version_name,
        version_code,
        last_update,
        source,
    }
}

struct PkgLock {
    path: PathBuf,
}

impl PkgLock {
    fn acquire(pkg: &str) -> Option<Self> {
        let dir = Path::new(STATE_DIR).join("locks").join(format!("{pkg}.lock"));
        fs::create_dir_all(Path::new(STATE_DIR).join("locks")).ok()?;
        match fs::create_dir(&dir) {
            Ok(()) => {
                let _ = fs::write(dir.join("pid"), std::process::id().to_string());
                Some(Self { path: dir })
            }
            Err(_) => None,
        }
    }
}

impl Drop for PkgLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn append_history(line: &str) {
    let _ = fs::create_dir_all(STATE_DIR);
    let path = Path::new(STATE_DIR).join("history.jsonl");
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{line}");
    }
}

fn die(msg: &str, code: i32) -> ! {
    let _ = writeln!(io::stderr(), "{msg}");
    std::process::exit(code);
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let Some(cmd) = args.first().map(|s| s.as_str()) else {
        die("Usage: env | list [all|user|system] | status-all | info PKG | dump PKG | compile PKG MODE [--force] [--secondary] [--layouts] | reset PKG | cleanup | bg-dexopt | config-get | config-set JSON | history-get [LIMIT] | history-clear", 2);
    };

    match cmd {
        "env" => {
            let sdk = get_sdk();
            let rel = get_prop("ro.build.version.release");
            let abi = get_prop("ro.product.cpu.abi");
            let art_svc = sdk >= 34;
            let layouts = (29..34).contains(&sdk);
            println!(
                r#"{{"sdk":{sdk},"release":"{}","abi":"{}","artService":{art_svc},"compileLayouts":{layouts},"backend":"rust","stateDir":"{STATE_DIR}"}}"#,
                json_escape(&rel),
                json_escape(&abi)
            );
        }
        "list" => {
            let scope = args.get(1).map(|s| s.as_str()).unwrap_or("all");
            let pm_args: Vec<&str> = match scope {
                "user" => vec!["list", "packages", "-3"],
                "system" => vec!["list", "packages", "-s"],
                "all" => vec!["list", "packages"],
                _ => die("Invalid scope", 2),
            };
            let (_, out) = run_cmd("pm", &pm_args);
            let mut pkgs: Vec<String> = out
                .lines()
                .filter_map(|l| l.strip_prefix("package:"))
                .map(|s| s.trim().to_string())
                .filter(|s| valid_package(s))
                .collect();
            pkgs.sort();
            pkgs.dedup();
            for p in pkgs {
                println!("{p}");
            }
        }
        "status-all" => {
            let sdk = get_sdk();
            let (_, out) = if sdk >= 34 {
                run_cmd("pm", &["art", "dump"])
            } else {
                run_cmd("dumpsys", &["package", "dexopt"])
            };
            let mut cur_pkg = String::new();
            let mut cur_st = String::new();
            let mut cur_rs = String::new();
            for line in out.lines() {
                let t = line.trim();
                if t.starts_with('[') && t.ends_with(']') {
                    if !cur_pkg.is_empty() && !cur_st.is_empty() {
                        println!("{cur_pkg}\t{cur_st}\t{cur_rs}\t");
                    }
                    let inner = &t[1..t.len() - 1];
                    if valid_package(inner) {
                        cur_pkg = inner.to_string();
                        cur_st.clear();
                        cur_rs.clear();
                    } else {
                        cur_pkg.clear();
                    }
                } else if !cur_pkg.is_empty() && cur_st.is_empty() && t.contains("status=") {
                    if let Some(s) = extract_kv(t, "status") {
                        cur_st = s;
                    }
                    if let Some(r) = extract_kv(t, "reason") {
                        cur_rs = r;
                    }
                }
            }
            if !cur_pkg.is_empty() && !cur_st.is_empty() {
                println!("{cur_pkg}\t{cur_st}\t{cur_rs}\t");
            }
        }
        "info" => {
            let pkg = args.get(1).map(|s| s.as_str()).unwrap_or("");
            if !valid_package(pkg) {
                die("Invalid package name", 2);
            }
            let info = parse_info(pkg);
            println!(
                r#"{{"package":"{}","status":"{}","reason":"{}","artKb":"{}","odexKb":"{}","vdexKb":"{}","versionName":"{}","versionCode":"{}","lastUpdateTime":"{}","source":"{}"}}"#,
                json_escape(pkg),
                json_escape(&info.status),
                json_escape(&info.reason),
                json_escape(&info.art_kb),
                json_escape(&info.odex_kb),
                json_escape(&info.vdex_kb),
                json_escape(&info.version_name),
                json_escape(&info.version_code),
                json_escape(&info.last_update),
                json_escape(&info.source)
            );
        }
        "dump" => {
            let pkg = args.get(1).map(|s| s.as_str()).unwrap_or("");
            if !valid_package(pkg) {
                die("Invalid package name", 2);
            }
            let (source, raw) = query_raw(pkg);
            println!("SOURCE={source}\n{raw}");
        }
        "compile" => {
            let pkg = args.get(1).map(|s| s.as_str()).unwrap_or("");
            let mode = args.get(2).map(|s| s.as_str()).unwrap_or("speed-profile");
            if !valid_package(pkg) || !valid_filter(mode) {
                die("Invalid package or compiler filter", 2);
            }
            let force = args.iter().any(|a| a == "--force");
            let secondary = args.iter().any(|a| a == "--secondary");
            let layouts = args.iter().any(|a| a == "--layouts");

            let Some(_lock) = PkgLock::acquire(pkg) else {
                println!(
                    r#"{{"package":"{}","requested":"{}","applied":"unknown","reason":"locked","outcome":"failed","durationMs":0,"exitCode":11,"error":"Package is already being optimized by another worker."}}"#,
                    json_escape(pkg),
                    json_escape(mode)
                );
                return;
            };

            let before = parse_info(pkg);
            if !force && before.status == mode {
                println!(
                    r#"{{"package":"{}","requested":"{}","applied":"{}","before":"{}","reason":"already-optimized","outcome":"skipped","durationMs":0,"exitCode":0,"output":"Already compiled with {} (skipped)."}}"#,
                    json_escape(pkg),
                    json_escape(mode),
                    json_escape(&before.status),
                    json_escape(&before.status),
                    json_escape(mode)
                );
                return;
            }

            let t0 = Instant::now();
            let mut cmd_args = vec!["package", "compile", "-m", mode];
            if force {
                cmd_args.push("-f");
            }
            cmd_args.push(pkg);
            let (rc, mut out) = run_cmd("cmd", &cmd_args);

            if rc == 0 && secondary {
                let (sec_rc, sec_out) =
                    run_cmd("cmd", &["package", "compile", "-m", mode, "--secondary-dex", pkg]);
                out.push_str(&format!("\n[secondary-dex rc={sec_rc}] {sec_out}"));
            }

            let sdk = get_sdk();
            if rc == 0 && layouts && (29..34).contains(&sdk) {
                let (lay_rc, lay_out) =
                    run_cmd("cmd", &["package", "compile", "--compile-layouts", pkg]);
                out.push_str(&format!("\n[compile-layouts rc={lay_rc}] {lay_out}"));
            }

            let dur_ms = t0.elapsed().as_millis();
            let after = parse_info(pkg);
            let outcome = if rc != 0 {
                "failed"
            } else if after.status == mode {
                "applied"
            } else if after.status.is_empty() || after.status == "unknown" {
                "unverified"
            } else {
                "fallback"
            };

            let line = format!(
                r#"{{"ts":{},"package":"{}","requested":"{}","applied":"{}","before":"{}","reason":"{}","outcome":"{outcome}","durationMs":{dur_ms},"exitCode":{rc},"artKb":"{}","odexKb":"{}","vdexKb":"{}","versionCode":"{}","lastUpdateTime":"{}","output":"{}"}}"#,
                now_ms(),
                json_escape(pkg),
                json_escape(mode),
                json_escape(&after.status),
                json_escape(&before.status),
                json_escape(&after.reason),
                json_escape(&after.art_kb),
                json_escape(&after.odex_kb),
                json_escape(&after.vdex_kb),
                json_escape(&after.version_code),
                json_escape(&after.last_update),
                json_escape(&out)
            );
            append_history(&line);
            println!("{line}");
        }
        "reset" => {
            let pkg = args.get(1).map(|s| s.as_str()).unwrap_or("");
            if !valid_package(pkg) {
                die("Invalid package name", 2);
            }
            let Some(_lock) = PkgLock::acquire(pkg) else {
                println!(
                    r#"{{"package":"{}","requested":"reset","applied":"unknown","outcome":"failed","durationMs":0,"exitCode":11,"error":"Package is already being optimized by another worker."}}"#,
                    json_escape(pkg)
                );
                return;
            };
            let t0 = Instant::now();
            let (rc, out) = run_cmd("cmd", &["package", "compile", "--reset", pkg]);
            let dur_ms = t0.elapsed().as_millis();
            let after = parse_info(pkg);
            let outcome = if rc == 0 { "applied" } else { "failed" };
            let line = format!(
                r#"{{"ts":{},"package":"{}","requested":"reset","applied":"{}","reason":"{}","outcome":"{outcome}","durationMs":{dur_ms},"exitCode":{rc},"output":"{}"}}"#,
                now_ms(),
                json_escape(pkg),
                json_escape(&after.status),
                json_escape(&after.reason),
                json_escape(&out)
            );
            append_history(&line);
            println!("{line}");
        }
        "cleanup" => {
            if get_sdk() < 34 {
                println!(r#"{{"supported":false,"outcome":"unsupported","output":"pm art cleanup requires Android 14 (API 34) or newer."}}"#);
                return;
            }
            let t0 = Instant::now();
            let (rc, out) = run_cmd("pm", &["art", "cleanup"]);
            let outcome = if rc == 0 { "ok" } else { "failed" };
            println!(
                r#"{{"supported":true,"outcome":"{outcome}","exitCode":{rc},"durationMs":{},"output":"{}"}}"#,
                t0.elapsed().as_millis(),
                json_escape(&out)
            );
        }
        "bg-dexopt" => {
            let t0 = Instant::now();
            let (rc, out) = if get_sdk() >= 34 {
                run_cmd("pm", &["art", "dexopt-packages", "-r", "bg-dexopt"])
            } else {
                run_cmd("cmd", &["package", "bg-dexopt-job"])
            };
            let outcome = if rc == 0 { "ok" } else { "failed" };
            println!(
                r#"{{"outcome":"{outcome}","exitCode":{rc},"durationMs":{},"output":"{}"}}"#,
                t0.elapsed().as_millis(),
                json_escape(&out)
            );
        }
        "config-get" => {
            let path = Path::new(STATE_DIR).join("config.json");
            match fs::read_to_string(path) {
                Ok(content) => print!("{content}"),
                Err(_) => println!("{{}}"),
            }
        }
        "config-set" => {
            let payload = args.get(1).map(|s| s.as_str()).unwrap_or("");
            if payload.is_empty() {
                die("Missing JSON config payload", 2);
            }
            let _ = fs::create_dir_all(STATE_DIR);
            let tmp = Path::new(STATE_DIR).join(format!("config.json.tmp.{}", std::process::id()));
            let target = Path::new(STATE_DIR).join("config.json");
            fs::write(&tmp, format!("{payload}\n")).unwrap_or_else(|e| die(&e.to_string(), 1));
            fs::rename(&tmp, &target).unwrap_or_else(|e| {
                let _ = fs::remove_file(&tmp);
                die(&e.to_string(), 1);
            });
            println!(r#"{{"ok":true}}"#);
        }
        "history-get" => {
            let limit: usize = args
                .get(1)
                .and_then(|s| s.parse().ok())
                .unwrap_or(200);
            let path = Path::new(STATE_DIR).join("history.jsonl");
            if let Ok(content) = fs::read_to_string(path) {
                let lines: Vec<&str> = content.lines().collect();
                let start = lines.len().saturating_sub(limit);
                for line in &lines[start..] {
                    println!("{line}");
                }
            }
        }
        "job-start" => {
            let job_id = args.get(1).map(|s| s.as_str()).unwrap_or("");
            if job_id.is_empty()
                || !job_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            {
                die("Invalid job id", 2);
            }
            if args.len() < 3 {
                die("Missing subcommand for job-start", 2);
            }
            let jobs_dir = Path::new(STATE_DIR).join("jobs");
            let _ = fs::create_dir_all(&jobs_dir);
            let res_file = jobs_dir.join(format!("{job_id}.json"));
            let pid_file = jobs_dir.join(format!("{job_id}.pid"));
            let _ = fs::remove_file(&res_file);
            let _ = fs::remove_file(&pid_file);

            let exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("dexmgr"));
            let sub_args = &args[2..];
            let mut sh_cmd = format!(
                "'{}'",
                exe.to_string_lossy().replace(''', "'\''")
            );
            for a in sub_args {
                sh_cmd.push_str(&format!(" '{}'", a.replace(''', "'\''")));
            }
            let tmp_file = jobs_dir.join(format!("{job_id}.tmp"));
            let err_file = jobs_dir.join(format!("{job_id}.err"));
            let wrapper = format!(
                "{sh_cmd} > '{}' 2>'{}'; rc=$?; if [ -s '{}' ]; then mv -f '{}' '{}'; else msg=$(cat '{}' 2>/dev/null); printf '{{"outcome":"failed","exitCode":%s,"output":"%s"}}\n' "$rc" "$(printf '%s' "$msg" | tr '\r\n' '  ' | sed 's/"/\\"/g')" > '{}'; rm -f '{}'; fi; rm -f '{}' '{}'",
                tmp_file.display(),
                err_file.display(),
                tmp_file.display(),
                tmp_file.display(),
                res_file.display(),
                err_file.display(),
                res_file.display(),
                tmp_file.display(),
                pid_file.display(),
                err_file.display()
            );
            match Command::new("sh")
                .arg("-c")
                .arg(wrapper)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(child) => {
                    let pid = child.id();
                    let _ = fs::write(&pid_file, pid.to_string());
                    println!(
                        r#"{{"started":true,"jobId":"{}","pid":{pid}}}"#,
                        json_escape(job_id)
                    );
                }
                Err(e) => {
                    println!(
                        r#"{{"started":false,"outcome":"failed","error":"{}"}}"#,
                        json_escape(&e.to_string())
                    );
                }
            }
        }
        "job-status" => {
            let job_id = args.get(1).map(|s| s.as_str()).unwrap_or("");
            if job_id.is_empty()
                || !job_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
            {
                die("Invalid job id", 2);
            }
            let jobs_dir = Path::new(STATE_DIR).join("jobs");
            let res_file = jobs_dir.join(format!("{job_id}.json"));
            let pid_file = jobs_dir.join(format!("{job_id}.pid"));
            if let Ok(content) = fs::read_to_string(&res_file) {
                print!("{content}");
                let _ = fs::remove_file(&res_file);
                let _ = fs::remove_file(&pid_file);
                return;
            }
            let mut alive = false;
            if let Ok(pid_str) = fs::read_to_string(&pid_file) {
                if let Ok(pid) = pid_str.trim().parse::<u32>() {
                    alive = Path::new(&format!("/proc/{pid}")).exists();
                }
            }
            if alive {
                println!(r#"{{"done":false,"alive":true}}"#);
            } else {
                let _ = fs::remove_file(&pid_file);
                println!(
                    r#"{{"done":true,"outcome":"failed","error":"Background job exited without writing a result."}}"#
                );
            }
        }
        "history-clear" => {
            let _ = fs::write(Path::new(STATE_DIR).join("history.jsonl"), "");
            println!(r#"{{"ok":true}}"#);
        }
        _ => die(&format!("Unknown command: {cmd}"), 2),
    }
}
