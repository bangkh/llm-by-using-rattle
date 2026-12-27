use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};

// Only an exact v0 hello fixture, not a JSON parser.
pub fn pipe() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    let mut chunk = [0u8; 4096];
    let mut line = Vec::new();
    let mut size = 0;
    loop {
        let count = input.read(&mut chunk)?;
        if count == 0 { return Ok(()); }
        for &byte in &chunk[..count] {
            let previous = size;
            size = crate::policy::next_size(size, byte);
            if byte == 10 {
                if previous > 1048576 {
                    out.write_all(b"{\"t\":\"error\",\"code\":\"line_too_long\",\"message\":\"limit\"}\n")?;
                } else if line.as_slice() == b"{\"t\":\"hello\",\"version\":0}" {
                    out.write_all(b"{\"t\":\"ready\",\"version\":0,\"models\":[]}\n")?;
                } else {
                    out.write_all(b"{\"t\":\"error\",\"code\":\"unknown_type\",\"message\":\"probe\"}\n")?;
                }
                out.flush()?;
                line.clear();
            } else if size <= 1048576 {
                line.push(byte);
            }
        }
    }
}

pub fn loopback() -> io::Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let mut client = TcpStream::connect(listener.local_addr()?)?;
    let (mut server, _) = listener.accept()?;
    client.write_all(b"ok")?;
    let mut bytes = [0u8; 2];
    server.read_exact(&mut bytes)?;
    server.write_all(&bytes)?;
    client.read_exact(&mut bytes)?;
    if bytes == *b"ok" { println!("tcp-ok"); }
    Ok(())
}
