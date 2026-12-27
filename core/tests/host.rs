use json::Value;

fn frames(bytes: &[u8], split: usize) -> Vec<Result<Vec<u8>, ()>> {
    let mut reader = lines::Lines::new();
    let mut out = Vec::new();
    for chunk in bytes.chunks(split) { reader.push(chunk, &mut out); }
    out
}

#[test]
fn line_limits_and_recovery() {
    let long = vec![b'x'; lines::MAX_LINE];
    let input = [long.as_slice(), b"\n", &long, b"x\n\n{}\npartial"].concat();
    let want = vec![Ok(long), Err(()), Ok(vec![]), Ok(b"{}".to_vec())];
    for size in [1, 7, lines::CHUNK, input.len()] {
        assert_eq!(frames(&input, size), want);
    }
}

#[test]
fn base64_vectors() {
    for (i, enc) in ["", "Zg==", "Zm8=", "Zm9v", "Zm9vYg==", "Zm9vYmE=", "Zm9vYmFy"].iter().enumerate() {
        let bytes = &b"foobar"[..i];
        assert_eq!(base64::encode(bytes), enc.as_bytes());
        assert_eq!(base64::decode(enc.as_bytes()).unwrap(), bytes);
    }
    assert_eq!(base64::encode(&[251, 255, 255]), b"+///");
    for bad in ["x", "AA", "AA=", "A===", "=AAA", "AA=A", "AA==AAAA", "AAA=AAAA", "AB==", "AAB=", "-_==", "a b ", "abcd\n", "aaa!"] {
        assert!(base64::decode(bad.as_bytes()).is_err(), "{bad}");
    }
}

#[test]
fn json_boundaries() {
    for bad in ["", "  ", "+0", "-01", "1.", "00", "1e+", "1.2.3", "NaN", "[]x", "[[]", "[1,]", "[,1]",
                r#"{"a":1,}"#, "{null:1}", r#"{"x" 3}"#, r#""\u123""#, r#""\q""#, r#""\ud800""#, r#""\udc00""#,
                r#""\uD800\uD800""#, "\"\n\"", "\u{a0}null"] {
        assert!(json::parse(bad.as_bytes()).is_err(), "{bad:?}");
    }
    assert!(json::parse(b"\"\xff\"").is_err());
    let v = json::parse(br#"{"x":"old","x":"\uD83E\uDD80","b":[true,false,null,-0.125e+9,"\b\f\r\n\t\/\\\"\u0000"]}"#).unwrap();
    assert_eq!(v.get("x").unwrap().text(), Some("🦀"));
    let encoded = json::serialize(&v).unwrap();
    assert_eq!(json::serialize(&json::parse(&encoded).unwrap()).unwrap(), encoded);
    for n in [32, 33, 5000] {
        let input = format!("{}0{}", "[".repeat(n), "]".repeat(n));
        assert_eq!(json::parse(input.as_bytes()).is_ok(), n == 32);
    }
    let mut exact = vec![b' '; json::MAX_INPUT];
    exact[0] = b'0';
    assert!(json::parse(&exact).is_ok());
    exact.push(b' ');
    assert!(json::parse(&exact).is_err());
    assert!(json::serialize(&Value::Text("\n".repeat(json::MAX_INPUT / 2))).is_err());
    assert!(json::serialize(&Value::Number("0,null".into())).is_err());
}

#[test]
fn random_frames_and_codecs() {
    let mut seed = 0x9e3779b97f4a7c15u64;
    let mut next = || { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; seed as usize };
    let alphabet = b"{}[]:,\"\\u01239-trefn.a \r\n";
    for case in 0..3000 {
        let mut bytes: Vec<u8> = (0..next() % 256).map(|_| if case % 2 == 0 {
            next() as u8
        } else { alphabet[next() % alphabet.len()] }).collect();
        assert_eq!(base64::decode(&base64::encode(&bytes)).unwrap(), bytes);
        if let Ok(raw) = base64::decode(&bytes) { assert_eq!(base64::encode(&raw), bytes); }
        if let Ok(v) = json::parse(&bytes) {
            let wire = json::serialize(&v).unwrap();
            assert_eq!(json::serialize(&json::parse(&wire).unwrap()).unwrap(), wire);
        }
        bytes.push(10);
        let mut reader = lines::Lines::new();
        let mut split = Vec::new();
        let mut i = 0;
        while i < bytes.len() {
            let end = (i + 1 + next() % 20).min(bytes.len());
            reader.push(&bytes[i..end], &mut split);
            i = end;
        }
        let want: Vec<_> = bytes[..bytes.len() - 1].split(|b| *b == 10).map(|s| Ok(s.to_vec())).collect();
        assert_eq!(split, want);
    }
}

#[test]
fn provider_fixtures_across_all_splits() {
    for (name, count) in [("basic", 6), ("midstream-error", 2)] {
        let input = std::fs::read(format!("../fixtures/sse/{name}.sse")).unwrap();
        for size in 1..=input.len() {
            let mut stream = sse::Sse::new();
            let mut out = Vec::new();
            for chunk in input.chunks(size) {
                let raw = base64::decode(&base64::encode(chunk)).unwrap();
                assert_eq!(stream.push(&raw, &mut out), 0);
            }
            assert_eq!(stream.finish(&mut out), 0);
            assert_eq!(out.len(), count);
            for event in &out {
                if event == b"[DONE]" { continue; }
                let v = json::parse(event).unwrap();
                assert_eq!(&json::serialize(&v).unwrap(), event);
            }
        }
    }
}

#[test]
fn live_stream_bounds() {
    use provider::{Error, Reply, MAX_CHUNK, MAX_TEXT};
    let mut out = Vec::new();
    let mut stream = Reply::new();
    assert!(matches!(stream.chunk(b"AB==", &mut out), Err(Error::BadChunk)));
    let huge = base64::encode(&vec![0; MAX_CHUNK + 1]);
    assert!(matches!(stream.chunk(&huge, &mut out), Err(Error::TooLarge)));
    let piece = base64::encode("data: {\"choices\":[{\"delta\":{\"content\":\"가\"}}]}\n\n".as_bytes());
    stream.text = "x".repeat(MAX_TEXT - 3);
    assert!(stream.chunk(&piece, &mut out).is_ok());
    assert!(matches!(stream.chunk(&piece, &mut out), Err(Error::TooLarge)));
    assert_eq!(out, ["가"]);
    assert_eq!(stream.text.len(), MAX_TEXT);
    let mut stream = Reply::new();
    let mut long = b"data: ".to_vec();
    long.resize(sse::MAX_LINE, b'x');
    long.push(10);
    let enc = base64::encode(&long);
    for _ in 0..16 { assert!(stream.chunk(&enc, &mut out).is_ok()); }
    assert!(matches!(stream.chunk(&enc, &mut out), Err(Error::TooLarge)));
    let mut stream = Reply::new();
    assert!(stream.chunk(&base64::encode(&long[..sse::MAX_LINE]), &mut out).is_ok());
    assert!(matches!(stream.chunk(b"eA==", &mut out), Err(Error::TooLarge)));
}
