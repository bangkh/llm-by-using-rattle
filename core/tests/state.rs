// Host tests for the Phase 3 modules: router, budget, store. Contracts are stripped; no Rattle verdict.

const CATS: [&str; 4] = ["chat", "coding", "writing", "analysis"];

#[test]
fn router_matches_the_shared_fixture() {
    // Same file as shell/tests/shell.test.ts reads for the TS categorize().
    let table = std::fs::read_to_string("../fixtures/router.tsv").unwrap();
    let mut n = 0;
    for line in table.lines() {
        let (text, want) = line.split_once('\t').unwrap();
        assert_eq!(CATS[router::category(text.as_bytes()) as usize], want, "{text:?}");
        n += 1;
    }
    assert!(n >= 30);
}

#[test]
fn router_find_edges() {
    assert!(router::find(b"abc", b"abc", true));
    assert!(!router::find(b"ab", b"abc", false));
    assert!(!router::find(b"abc", b"", false));
    assert!(router::find(b"xABCx", b"abc", false));
    assert!(!router::find(b"xabcx", b"abc", true));
    assert!(router::find(b"x abc", b"abc", true));
    // Every byte value and position: no panic.
    for b in 0..=255u8 {
        for len in 0..4 {
            let text = vec![b; len];
            let _ = router::category(&text);
            let _ = router::find(&text, &[b], true);
        }
    }
}

#[test]
fn router_pick() {
    let chat = 1 << router::CHAT;
    let coding = 1 << router::CODING;
    let writing = 1 << router::WRITING;
    assert_eq!(router::pick(router::CODING, &[]), None);
    assert_eq!(router::pick(router::CODING, &[chat, coding | writing]), Some(1));
    assert_eq!(router::pick(router::ANALYSIS, &[writing, chat]), Some(1));
    assert_eq!(router::pick(router::ANALYSIS, &[writing, coding]), Some(0));
    assert_eq!(router::pick(200, &[writing, chat]), Some(1));
}

#[test]
fn budget_room_and_tokens() {
    assert_eq!(budget::tokens(0), 0);
    assert_eq!(budget::tokens(1), 1);
    assert_eq!(budget::tokens(3), 1);
    assert_eq!(budget::tokens(4), 2);
    for b in 0..1000 {
        let t = budget::tokens(b);
        assert!(b <= t * 3 && t * 3 < b + 3);
    }
    assert_eq!(budget::room(100, 10, 20, 30), Some(40));
    assert_eq!(budget::room(60, 10, 20, 30), Some(0));
    assert_eq!(budget::room(59, 10, 20, 30), None);
    assert_eq!(budget::room(5, 10, 0, 0), None);
    assert_eq!(budget::room(usize::MAX, usize::MAX, 1, 0), None);
}

#[test]
fn budget_quote_reserve() {
    // $3 / M input, $15 / M output.
    assert_eq!(budget::quote(1_000_000, 0, 3_000_000, 15_000_000), 3_000_000);
    assert_eq!(budget::quote(1, 0, 3_000_000, 15_000_000), 3);
    assert_eq!(budget::quote(1, 1, 1, 1), 1); // 2 / 1e6 rounds up
    assert_eq!(budget::quote(0, 0, 9, 9), 0);
    let max = budget::quote(u32::MAX, u32::MAX, budget::MAX_PRICE, budget::MAX_PRICE);
    assert_eq!(max, (2 * u32::MAX as u64 * budget::MAX_PRICE).div_ceil(1_000_000));
    assert!(budget::reserve(10, 4, 6));
    assert!(!budget::reserve(10, 4, 7));
    assert!(!budget::reserve(10, 11, 0));
    assert!(budget::reserve(u64::MAX, u64::MAX, 0));
}

fn records(log: &[u8]) -> (Vec<(Vec<u8>, Vec<u8>)>, store::Frame) {
    let mut pos = 0;
    let mut out = Vec::new();
    loop {
        match store::decode(log, pos) {
            store::Frame::Record { header, header_len, body, body_len, next } => {
                out.push((log[header..header + header_len].to_vec(), log[body..body + body_len].to_vec()));
                assert!(next > pos);
                pos = next;
            }
            end => return (out, end),
        }
    }
}

fn kind(f: &store::Frame) -> &'static str {
    match f {
        store::Frame::Record { .. } => "record",
        store::Frame::End => "end",
        store::Frame::Torn => "torn",
        store::Frame::Corrupt => "corrupt",
    }
}

#[test]
fn store_round_trip_torn_and_corrupt() {
    let items: Vec<(Vec<u8>, Vec<u8>)> = vec![
        (b"{\"conv\":\"c1\"}".to_vec(), Vec::new()),
        (b"{}".to_vec(), "안녕 🦀".as_bytes().to_vec()),
        (Vec::new(), Vec::new()),
        (vec![b'h'; 300], vec![0; 3_000]),
    ];
    let mut log = Vec::new();
    let mut ends = vec![0];
    for (h, b) in &items {
        log.extend(store::encode(h, b).unwrap());
        ends.push(log.len());
    }
    let (got, end) = records(&log);
    assert_eq!(got, items);
    assert_eq!(kind(&end), "end");

    // Every truncation keeps exactly the complete frames and reports a torn tail.
    for cut in 0..log.len() {
        let (got, end) = records(&log[..cut]);
        let whole = ends.iter().filter(|&&e| e <= cut).count() - 1;
        assert_eq!(got.len(), whole, "cut {cut}");
        assert_eq!(kind(&end), if ends.contains(&cut) { "end" } else { "torn" }, "cut {cut}");
    }

    // A zero-filled tail of any length after good frames is torn.
    for zeros in [1, 7, 8, 12, 100, 5000] {
        let mut z = log.clone();
        z.resize(log.len() + zeros, 0);
        let (got, end) = records(&z);
        assert_eq!((got.len(), kind(&end)), (items.len(), "torn"), "{zeros} zeros");
    }

    // A flipped byte inside an earlier frame is corrupt; in the last frame it counts as torn.
    let mut bad = log.clone();
    bad[ends[1] + 9] ^= 1;
    let (got, end) = records(&bad);
    assert_eq!((got.len(), kind(&end)), (1, "corrupt"));
    let mut last = log.clone();
    let n = last.len();
    last[n - 5] ^= 1;
    assert_eq!(kind(&records(&last).1), "torn");

    // A damaged length that points past the end looks torn, but the whole records behind it say otherwise.
    let mut long = log.clone();
    long[ends[1] + 2] = 1;
    let (got, end) = records(&long);
    assert_eq!((got.len(), kind(&end)), (1, "torn"));
    assert!(store::resumes(&long, ends[1]));
    for cut in ends[3] + 1..log.len() { assert!(!store::resumes(&log[..cut], ends[3]), "cut {cut}"); }
    let mut z = log.clone();
    z.resize(log.len() + 1_000_000, 0);
    assert!(!store::resumes(&z, log.len()));

    // Lengths over the limits.
    let mut huge = log.clone();
    huge[ends[1] + 7] = 0xff;
    assert_eq!(kind(&records(&huge).1), "corrupt");
    assert!(store::encode(&vec![0; store::MAX_HEADER + 1], b"").is_none());
    assert!(store::encode(b"", &vec![0; store::MAX_BODY + 1]).is_none());
    assert!(store::encode(&vec![0; store::MAX_HEADER], &vec![0; store::MAX_BODY]).is_some());
}

#[test]
fn store_decode_never_panics_on_noise() {
    let mut x: u32 = 12345;
    for len in 0..400 {
        let buf: Vec<u8> = (0..len).map(|_| { x = x.wrapping_mul(1103515245).wrapping_add(12345); (x >> 16) as u8 }).collect();
        let _ = records(&buf);
    }
}

fn transfer(id: &str, req: &str) -> session::Transfer {
    session::Transfer { id: id.into(), req: req.into(), model: "a".into(), conv: "c1".into(), primary: true,
        status: 0, refusal: Vec::new(), reply: provider::Reply::new(), price: (0, 0), hold: 0 }
}

#[test]
fn session_ends_each_request_once() {
    let mut s = session::Session::new();
    assert_eq!((s.next_req(), s.next_req()), (1, 2));
    s.add(transfer("u1", "r1"));
    s.add(transfer("u1", "r2"));
    s.add(transfer("u2", "r3"));
    assert_eq!(s.find("r9"), None);
    assert_eq!(s.of_chat("u9"), None);
    let i = s.find("r2").unwrap();
    s.get(i).status = 200;
    let t = s.take(i);
    assert_eq!((t.req.as_str(), t.status), ("r2", 200));
    assert_eq!(s.find("r2"), None, "a taken request is gone, so it cannot end twice");
    while let Some(i) = s.of_chat("u1") { s.take(i); }
    assert_eq!((s.find("r1"), s.find("r3").is_some()), (None, true));
}
