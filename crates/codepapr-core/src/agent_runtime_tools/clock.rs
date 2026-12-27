use serde_json::{json, Value};

pub(super) fn local_time_now() -> Value {
    let unix_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let (year, month, day, hour, min, sec, wday, offset_minutes, zone) = local_civil_clock();
    let sign = if offset_minutes >= 0 { '+' } else { '-' };
    let abs = offset_minutes.abs();
    let offset_hours = abs / 60;
    let offset_remain = abs % 60;
    let weekday = [
        "Sunday",
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
    ]
    .get(wday as usize)
    .copied()
    .unwrap_or("Sunday");
    json!({
        "iso": format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}{sign}{offset_hours:02}:{offset_remain:02}"),
        "local": format!("{year:04}-{month:02}-{day:02} {hour:02}:{min:02}:{sec:02}"),
        "date": format!("{year:04}-{month:02}-{day:02}"),
        "time": format!("{hour:02}:{min:02}:{sec:02}"),
        "weekday": weekday,
        "timeZone": zone,
        "offsetMinutes": offset_minutes,
        "unixMs": unix_ms,
    })
}

fn local_civil_clock() -> (i32, i32, i32, i32, i32, i32, i32, i32, String) {
    #[cfg(unix)]
    {
        unsafe {
            let mut t: libc::time_t = 0;
            if libc::time(&mut t) == -1 {
                return (1970, 1, 1, 0, 0, 0, 4, 0, "UTC".to_string());
            }
            let mut tm = std::mem::zeroed::<libc::tm>();
            if libc::localtime_r(&t, &mut tm).is_null() {
                return (1970, 1, 1, 0, 0, 0, 4, 0, "UTC".to_string());
            }
            let offset_minutes = (tm.tm_gmtoff / 60) as i32;
            let zone = if tm.tm_zone.is_null() {
                "local".to_string()
            } else {
                std::ffi::CStr::from_ptr(tm.tm_zone)
                    .to_string_lossy()
                    .into_owned()
            };
            (
                tm.tm_year + 1900,
                tm.tm_mon + 1,
                tm.tm_mday,
                tm.tm_hour,
                tm.tm_min,
                tm.tm_sec,
                tm.tm_wday,
                offset_minutes,
                zone,
            )
        }
    }
    #[cfg(not(unix))]
    {
        (1970, 1, 1, 0, 0, 0, 4, 0, "UTC".to_string())
    }
}

pub(super) fn chrono_like_iso(timestamp: i64) -> String {
    // Keep a stable UTC-ish ISO without pulling chrono. JS used toISOString().
    let secs = timestamp.max(0) as u64;
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    let mut y = 1970u64;
    let mut remain_days = days;
    loop {
        let len = if y % 4 == 0 && (y % 100 != 0 || y % 400 == 0) {
            366
        } else {
            365
        };
        if remain_days < len {
            break;
        }
        remain_days -= len;
        y += 1;
    }
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let mdays = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 1u64;
    for dim in mdays {
        if remain_days < dim {
            break;
        }
        remain_days -= dim;
        month += 1;
    }
    let day = remain_days + 1;
    format!("{y:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.000Z")
}
