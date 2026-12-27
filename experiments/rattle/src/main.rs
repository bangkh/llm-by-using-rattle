mod policy;
mod transport;

// Numeric fields only. Prompts, credentials and user IDs stay outside this process.
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if run(&args).is_none() {
        println!("invalid");
    }
}

fn run(args: &[String]) -> Option<()> {
    if args.len() == 2 && args[1] == "pipe" {
        return transport::pipe().ok();
    }
    if args.len() == 2 && args[1] == "tcp" {
        return transport::loopback().ok();
    }
    if args.len() >= 6 && args[1] == "context" {
        let window = args[2].parse::<u32>().ok()?;
        let system = args[3].parse::<u32>().ok()?;
        let latest = args[4].parse::<u32>().ok()?;
        let output = args[5].parse::<u32>().ok()?;
        let mut room = policy::room(window, system, latest, output)?;
        let mut kept = 0;
        for turn in &args[6..] {
            let cost = turn.parse::<u32>().ok()?;
            if cost > room { break; }
            room -= cost;
            kept += 1;
        }
        println!("{} {}", kept, room);
        return Some(());
    }
    if args.len() == 9 && args[1] == "plan" {
        let requested = args[2].parse::<u8>().ok()?;
        let task = args[3].parse::<u8>().ok()?;
        let mask = args[4].parse::<u8>().ok()?;
        let prompt = args[5].parse::<u32>().ok()?;
        let output = args[6].parse::<u32>().ok()?;
        let balance = args[7].parse::<u64>().ok()?;
        let held = args[8].parse::<u64>().ok()?;
        if requested > 3 || task > 2 || mask > 7 || output == 0 {
            return None;
        }
        let model = policy::route(requested, task, mask);
        let cost = policy::quote(model, prompt, output);
        let hold = policy::reserve(balance, held, cost);
        let selected = if hold == 0 { 0 } else { model };
        println!("{} {}", selected, hold);
    } else if args.len() == 4 && args[1] == "settle" {
        let held = args[2].parse::<u64>().ok()?;
        let actual = args[3].parse::<u64>().ok()?;
        let (debit, release, loss) = policy::settle(held, actual);
        println!("{} {} {}", debit, release, loss);
    } else {
        return None;
    }
    Some(())
}
