// Local-path test (rustc, no Rattle verdict). check.sh builds this with a contract-free copy of src/lib.rt as sse.rs.
// Args: fixture files. Checks: expected events of fixtures, chunk-split invariance, no panic on random input, limits.
mod sse;
use sse::{Sse, MAX_EVENT, MAX_LINE};

fn run(input: &[u8], size: usize) -> (Vec<Vec<u8>>, usize) {
    let mut p = Sse::new();
    let mut out = Vec::new();
    let mut dropped = 0;
    for chunk in input.chunks(size.max(1)) {
        dropped += p.push(chunk, &mut out);
    }
    dropped += p.finish(&mut out);
    (out, dropped)
}

fn split_invariant(input: &[u8], sizes: &[usize]) -> Vec<Vec<u8>> {
    let whole = run(input, input.len().max(1));
    for &s in sizes {
        assert_eq!(run(input, s), whole, "split size {}", s);
    }
    whole.0
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let basic = std::fs::read(&args[1]).unwrap();
    let ev = split_invariant(&basic, &(1..=basic.len()).collect::<Vec<_>>());
    let texts: Vec<String> = ev.iter().map(|e| String::from_utf8(e.clone()).unwrap()).collect();
    assert_eq!(texts.len(), 6, "{:?}", texts);
    assert!(texts[1].contains("안녕하세요"));
    assert_eq!(texts[5], "[DONE]");
    let crlf: Vec<u8> = String::from_utf8(basic.clone()).unwrap().replace('\n', "\r\n").into_bytes();
    assert_eq!(split_invariant(&crlf, &[1, 2, 3, 7]), ev, "CRLF must give the same events");
    println!("fixture: {} events, all {} split sizes agree, CRLF agrees", ev.len(), basic.len());

    // Multi-line data, comment, other fields, optional space, unterminated tail.
    let cases: &[(&[u8], &[&str])] = &[
        (b"data: a\ndata:b\n\n", &["a\nb"]),
        (b": c\nevent: x\nid: 1\ndata:  two spaces\n\n", &[" two spaces"]),
        (b"data\n\ndata:\n\n", &[""]),
        (b"\n\n\n", &[]),
        (b"data: tail", &["tail"]),
        (b"data: a\r\n\r\ndata: b\n\n", &["a", "b"]),
        (b"data: a\rb\n\n", &["a\rb"]),
    ];
    for (input, want) in cases {
        let got = split_invariant(input, &[1, 2, 3]);
        let got: Vec<&str> = got.iter().map(|e| std::str::from_utf8(e).unwrap()).collect();
        assert_eq!(&got, want, "input {:?}", String::from_utf8_lossy(input));
    }
    println!("{} edge cases passed", cases.len());

    // Limits: an overlong line drops its event and nothing else.
    let mut long = b"data: ok1\n\ndata: ".to_vec();
    long.extend(std::iter::repeat(b'x').take(MAX_LINE + 10));
    long.extend_from_slice(b"\n\ndata: ok2\n\n");
    let (out, dropped) = run(&long, 4096);
    assert_eq!(out, vec![b"ok1".to_vec(), b"ok2".to_vec()]);
    assert_eq!(dropped, 1);
    let mut big = Vec::new();
    for _ in 0..(MAX_EVENT / 1000 + 2) {
        big.extend_from_slice(b"data: ");
        big.extend(std::iter::repeat(b'y').take(1000));
        big.push(b'\n');
    }
    big.extend_from_slice(b"\ndata: after\n\n");
    let (out, dropped) = run(&big, 65536);
    assert_eq!(out, vec![b"after".to_vec()]);
    assert_eq!(dropped, 1);
    println!("line and event limits passed");

    // Fuzz: random bytes over a small alphabet that hits every branch. No panic, invariance, bounds.
    let alphabet = b"data: \n\r:xe";
    let mut seed: u64 = 0x9e3779b97f4a7c15;
    let mut next = || { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; seed };
    for _ in 0..3000 {
        let len = (next() % 200) as usize;
        let input: Vec<u8> = (0..len).map(|_| alphabet[(next() % alphabet.len() as u64) as usize]).collect();
        let a = (next() % 9 + 1) as usize;
        let events = split_invariant(&input, &[1, a, 13]);
        for e in &events {
            assert!(e.len() <= MAX_EVENT);
        }
    }
    println!("fuzz: 3000 random inputs, split invariance held");
}
