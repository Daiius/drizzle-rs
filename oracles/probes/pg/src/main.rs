//! Probes bugs 1 and 2 of oracles/RESULTS.md on PostgreSQL's push_with.

use drizzle_migrations::RenameHints;

mod one_prev {
    use drizzle::postgres::prelude::*;
    #[PostgresTable(name = "a")]
    pub struct A {
        #[column(serial, primary)]
        pub id: i32,
        pub x: Option<i32>,
        pub y: Option<String>,
    }
    #[derive(PostgresSchema)]
    pub struct S {
        pub a: A,
    }
}
mod one_cur {
    use drizzle::postgres::prelude::*;
    #[PostgresTable(name = "c")]
    pub struct C {
        #[column(serial, primary)]
        pub id: i32,
        pub y: Option<String>,
    }
    #[derive(PostgresSchema)]
    pub struct S {
        pub c: C,
    }
}
mod two_prev {
    use drizzle::postgres::prelude::*;
    #[PostgresTable(name = "a")]
    pub struct A {
        #[column(serial, primary)]
        pub id: i32,
        pub x: Option<i32>,
    }
    #[PostgresTable(name = "b")]
    pub struct B {
        #[column(serial, primary)]
        pub id: i32,
        pub x: Option<i32>,
    }
    #[derive(PostgresSchema)]
    pub struct S {
        pub a: A,
        pub b: B,
    }
}
mod two_cur {
    use drizzle::postgres::prelude::*;
    #[PostgresTable(name = "b")]
    pub struct B {
        #[column(serial, primary)]
        pub id: i32,
        pub x: Option<i32>,
    }
    #[derive(PostgresSchema)]
    pub struct S {
        pub b: B,
    }
}
mod three {
    use drizzle::postgres::prelude::*;
    #[PostgresTable(name = "a")]
    pub struct A {
        #[column(serial, primary)]
        pub id: i32,
        pub x: Option<i32>,
    }
    #[derive(PostgresSchema)]
    pub struct S {
        pub a: A,
    }
}

mod four_prev {
    use drizzle::postgres::prelude::*;
    #[PostgresTable(name = "a")]
    pub struct A {
        #[column(serial, primary)]
        pub id: i32,
        pub x: Option<i32>,
        pub y: Option<i32>,
    }
    #[derive(PostgresSchema)]
    pub struct S {
        pub a: A,
    }
}
mod four_cur {
    use drizzle::postgres::prelude::*;
    #[PostgresTable(name = "a")]
    pub struct A {
        #[column(serial, primary)]
        pub id: i32,
        pub y: Option<i32>,
    }
    #[derive(PostgresSchema)]
    pub struct S {
        pub a: A,
    }
}

fn fresh(url: &str) -> postgres::Client {
    let mut c = postgres::Client::connect(url, postgres::NoTls).unwrap();
    c.batch_execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
        .unwrap();
    c
}

fn tables(url: &str) -> String {
    let mut c = postgres::Client::connect(url, postgres::NoTls).unwrap();
    let mut out = Vec::new();
    for r in c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1", &[]).unwrap() {
        let t: String = r.get(0);
        let n: i64 = c.query_one(&*format!("SELECT count(*) FROM \"{t}\""), &[]).unwrap().get(0);
        let cols: Vec<String> = c.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", &[&t]).unwrap().iter().map(|r| r.get(0)).collect();
        out.push(format!("{t}[{}]({n} rows)", cols.join(",")));
    }
    out.join(", ")
}

fn case<P: drizzle_migrations::Schema, C: drizzle_migrations::Schema>(
    url: &str,
    label: &str,
    insert: &str,
    hints: RenameHints,
) {
    let (db, _): (drizzle::postgres::sync::Drizzle<P>, P) =
        drizzle::postgres::sync::Drizzle::new(fresh(url));
    db.push(&P::default()).unwrap();
    postgres::Client::connect(url, postgres::NoTls)
        .unwrap()
        .batch_execute(insert)
        .unwrap();
    let before = tables(url);
    let (db, _): (drizzle::postgres::sync::Drizzle<C>, C) = drizzle::postgres::sync::Drizzle::new(
        postgres::Client::connect(url, postgres::NoTls).unwrap(),
    );
    let r = db.push_with(&C::default(), &hints);
    println!(
        "{label}\n  before: {before}\n  result: {}\n  after:  {}",
        match r {
            Ok(()) => "ok".to_string(),
            Err(e) => format!("error: {e}"),
        },
        tables(url)
    );
}

fn main() {
    let url = std::env::var("PG_URL").expect("PG_URL");
    case::<one_prev::S, one_cur::S>(
        &url,
        "bug 1: a(x, y) -> c(y), rename_table(a, c), a row with x = 1",
        "INSERT INTO a (x, y) VALUES (1, 'b')",
        RenameHints::new().rename_table("a", "c"),
    );
    case::<two_prev::S, two_cur::S>(
        &url,
        "bug 2: a(x), b(x) -> b(x), rename_table(a, b) (b stays), a row in a",
        "INSERT INTO a (x) VALUES (1)",
        RenameHints::new().rename_table("a", "b"),
    );
    case::<four_prev::S, four_cur::S>(
        &url,
        "bug 2: a(x, y) -> a(y), rename_column(a, x, y) (y stays), a row with x = 1",
        "INSERT INTO a (x, y) VALUES (1, 2)",
        RenameHints::new().rename_column("a", "x", "y"),
    );
    case::<three::S, three::S>(
        &url,
        "bug 2: a(x) -> a(x), rename_table(a, q) (no q), a row in a",
        "INSERT INTO a (x) VALUES (1)",
        RenameHints::new().rename_table("a", "q"),
    );
}
