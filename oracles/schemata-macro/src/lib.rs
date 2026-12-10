//! `#[mutate]` / `#[mutate("key")]`: rewrites the mutable sites of a function
//! or a method into `schemata::site` (eager) or `schemata::choose` (lazy).
//!
//! Operators:
//! - logical `||` ↔ `&&`; comparison `==` ↔ `!=`; boundary `<` → `<=` and so on;
//!   arithmetic `+` ↔ `-`, `*` ↔ `/`
//! - `!x` → `x`
//! - `.is_none()` ↔ `.is_some()`, `.is_some_and(f)` ↔ `.is_none_or(f)`,
//!   `.all(f)` ↔ `.any(f)`, `.max(x)` ↔ `.min(x)`
//! - a bool literal flipped
//! - an `if` condition fixed to `true`, and to `false`
//! - a call statement (`x.f(..);`, `f(..);`) removed
//!
//! An operator whose operands have no effects is eager: both values are
//! computed, so an unmutated run records whether the mutant would change the
//! value. Otherwise it is lazy: only the chosen branch runs. Conditions with
//! `let` (let-chains) are left alone, since a branch cannot hold them.
//!
//! The key (the attribute's string, or the function's name) names the
//! function in the mutant table and seeds the mutant ids, so give methods of
//! the same name distinct keys.

use proc_macro::TokenStream;
use quote::{format_ident, quote};
use syn::visit_mut::{self, VisitMut};
use syn::{BinOp, Block, Expr, ExprLit, ImplItemFn, ItemFn, Lit, Stmt, UnOp, parse_quote};

struct Site {
    id: u64,
    operator: &'static str,
    original: String,
    replacement: String,
}

struct Rewriter {
    key_hash: u64,
    next: u64,
    sites: Vec<Site>,
}

impl Rewriter {
    fn new_id(&mut self, operator: &'static str, original: String, replacement: String) -> u64 {
        self.next += 1;
        let id = (self.key_hash << 16) | self.next;
        self.sites.push(Site {
            id,
            operator,
            original,
            replacement,
        });
        id
    }
}

/// Methods taken to have no effects.
const PURE_METHODS: &[&str] = &[
    "is_none",
    "is_some",
    "len",
    "is_empty",
    "contains",
    "contains_key",
    "max",
    "min",
];

/// Whether `e` may be computed early, and twice.
fn is_pure(e: &Expr) -> bool {
    match e {
        Expr::Path(_) | Expr::Lit(_) => true,
        Expr::Field(f) => is_pure(&f.base),
        Expr::Paren(p) => is_pure(&p.expr),
        Expr::Reference(r) => r.mutability.is_none() && is_pure(&r.expr),
        Expr::Unary(u) => is_pure(&u.expr),
        Expr::Binary(b) => is_pure(&b.left) && is_pure(&b.right),
        Expr::MethodCall(m) => {
            PURE_METHODS.contains(&m.method.to_string().as_str())
                && is_pure(&m.receiver)
                && m.args.iter().all(is_pure)
        }
        // A rewritten site: made only from a pure expression.
        Expr::Block(_) => true,
        _ => false,
    }
}

/// Whether `e` holds a `let` (a let-chain), which a branch cannot hold.
fn has_let(e: &Expr) -> bool {
    match e {
        Expr::Let(_) => true,
        Expr::Binary(b) => has_let(&b.left) || has_let(&b.right),
        Expr::Paren(p) => has_let(&p.expr),
        _ => false,
    }
}

/// Wraps a rewritten expression in parentheses. A block or an `if` that
/// starts a statement ends the statement there, so `{ .. } || x` would parse
/// as a block followed by a closure.
fn parenthesize(e: &mut Expr) {
    let inner = e.clone();
    *e = parse_quote!((#inner));
}

fn swap_op(op: &BinOp) -> Option<(BinOp, &'static str)> {
    Some(match op {
        BinOp::Or(_) => (parse_quote!(&&), "logical"),
        BinOp::And(_) => (parse_quote!(||), "logical"),
        BinOp::Eq(_) => (parse_quote!(!=), "comparison"),
        BinOp::Ne(_) => (parse_quote!(==), "comparison"),
        BinOp::Lt(_) => (parse_quote!(<=), "boundary"),
        BinOp::Le(_) => (parse_quote!(<), "boundary"),
        BinOp::Gt(_) => (parse_quote!(>=), "boundary"),
        BinOp::Ge(_) => (parse_quote!(>), "boundary"),
        BinOp::Add(_) => (parse_quote!(-), "arithmetic"),
        BinOp::Sub(_) => (parse_quote!(+), "arithmetic"),
        BinOp::Mul(_) => (parse_quote!(/), "arithmetic"),
        BinOp::Div(_) => (parse_quote!(*), "arithmetic"),
        _ => return None,
    })
}

fn text(e: &impl quote::ToTokens) -> String {
    e.to_token_stream().to_string()
}

impl VisitMut for Rewriter {
    fn visit_block_mut(&mut self, block: &mut Block) {
        visit_mut::visit_block_mut(self, block);
        // A call statement, removed.
        for stmt in &mut block.stmts {
            let Stmt::Expr(e, Some(_)) = stmt else {
                continue;
            };
            let call: &Expr = match &*e {
                Expr::Await(a) => &a.base,
                other => other,
            };
            if !matches!(call, Expr::MethodCall(_) | Expr::Call(_)) {
                continue;
            }
            let id = self.new_id("statement", text(e), String::new());
            let inner = e.clone();
            *stmt = parse_quote!(if !::schemata::choose(#id) { #inner; });
        }
    }

    fn visit_expr_mut(&mut self, e: &mut Expr) {
        // Describe the mutant from the expression before rewriting.
        let before = e.clone();
        visit_mut::visit_expr_mut(self, e);

        match e {
            Expr::Binary(b) => {
                let Some((mop, operator)) = swap_op(&b.op) else {
                    return;
                };
                if has_let(&before) {
                    return;
                }
                let (l, r, op) = (&b.left, &b.right, &b.op);
                let Expr::Binary(ob) = &before else {
                    unreachable!()
                };
                let original = text(ob);
                let replacement = format!("{} {} {}", text(&ob.left), text(&mop), text(&ob.right));
                let id = self.new_id(operator, original, replacement);
                *e = if is_pure(l) && is_pure(r) {
                    match operator {
                        "logical" => parse_quote!({
                            let __l: bool = #l;
                            let __r: bool = #r;
                            ::schemata::site(#id, __l #op __r, __l #mop __r)
                        }),
                        // The mutated operation may overflow where the
                        // original does not: see `schemata::site_checked`.
                        "arithmetic" => parse_quote!({
                            let __l = #l;
                            let __r = #r;
                            ::schemata::site_checked(#id, __l #op __r, || __l #mop __r)
                        }),
                        _ => parse_quote!({
                            let __l = &(#l);
                            let __r = &(#r);
                            ::schemata::site(#id, __l #op __r, __l #mop __r)
                        }),
                    }
                } else {
                    parse_quote!(if ::schemata::choose(#id) { #l #mop #r } else { #l #op #r })
                };
                parenthesize(e);
            }
            Expr::Unary(u) if matches!(u.op, UnOp::Not(_)) => {
                let inner = &u.expr;
                let Expr::Unary(ou) = &before else {
                    unreachable!()
                };
                let id = self.new_id("negation", text(ou), text(&ou.expr));
                *e = parse_quote!({
                    let __x: bool = #inner;
                    ::schemata::site(#id, !__x, __x)
                });
                parenthesize(e);
            }
            Expr::MethodCall(m) => {
                let name = m.method.to_string();
                let (other, operator) = match (name.as_str(), m.args.len()) {
                    ("is_none", 0) => ("is_some", "option"),
                    ("is_some", 0) => ("is_none", "option"),
                    ("is_some_and", 1) => ("is_none_or", "option"),
                    ("is_none_or", 1) => ("is_some_and", "option"),
                    ("all", 1) => ("any", "quantifier"),
                    ("any", 1) => ("all", "quantifier"),
                    ("max", 1) => ("min", "minmax"),
                    ("min", 1) => ("max", "minmax"),
                    _ => return,
                };
                let (recv, args) = (&m.receiver, &m.args);
                let (a, b) = (format_ident!("{}", name), format_ident!("{}", other));
                let Expr::MethodCall(om) = &before else {
                    unreachable!()
                };
                let original = text(om);
                let args_text = om.args.iter().map(text).collect::<Vec<_>>().join(", ");
                let replacement = format!("{}.{}({})", text(&om.receiver), other, args_text);
                let id = self.new_id(operator, original, replacement);
                *e = if is_pure(recv) && args.iter().all(is_pure) {
                    parse_quote!({
                        let __v = &(#recv);
                        ::schemata::site(#id, __v.#a(#args), __v.#b(#args))
                    })
                } else {
                    parse_quote!(if ::schemata::choose(#id) { #recv.#b(#args) } else { #recv.#a(#args) })
                };
                parenthesize(e);
            }
            Expr::Lit(ExprLit {
                lit: Lit::Bool(v), ..
            }) => {
                let (orig, repl) = (v.value, !v.value);
                let id = self.new_id("literal", orig.to_string(), repl.to_string());
                *e = parse_quote!(::schemata::site(#id, #orig, #repl));
            }
            Expr::If(i) if !has_let(&i.cond) => {
                let cond = &i.cond;
                let Expr::If(oi) = &before else {
                    unreachable!()
                };
                let original = text(&oi.cond);
                let id_t = self.new_id("condition", original.clone(), "true".into());
                let id_f = self.new_id("condition", original, "false".into());
                *i.cond = parse_quote!({
                    let __c: bool = #cond;
                    let __c = ::schemata::site(#id_t, __c, true);
                    ::schemata::site(#id_f, __c, false)
                });
            }
            _ => {}
        }
    }
}

/// FNV-1a (32 bit): the high bits of each mutant id.
fn fnv1a(s: &str) -> u64 {
    let mut h: u32 = 0x811c9dc5;
    for b in s.bytes() {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h as u64
}

/// Writes the mutants of `key` to `$SCHEMATA_TABLE_DIR/<key>.json`, one JSON
/// object per line, when the variable is set at build time. The engine's
/// functions are private, so the table leaves the build this way rather than
/// through a constant. (Cargo does not track the variable: build into a target
/// directory of its own.)
fn write_table(key: &str, sites: &[Site]) {
    let Ok(dir) = std::env::var("SCHEMATA_TABLE_DIR") else {
        return;
    };
    let esc = |s: &str| {
        s.chars()
            .map(|c| match c {
                '\\' => "\\\\".to_string(),
                '"' => "\\\"".to_string(),
                c if c.is_control() => format!("\\u{:04x}", c as u32),
                c => c.to_string(),
            })
            .collect::<String>()
    };
    let lines: String = sites
        .iter()
        .map(|s| {
            format!(
                "{{\"id\":{},\"function\":\"{}\",\"operator\":\"{}\",\"original\":\"{}\",\"replacement\":\"{}\"}}\n",
                s.id,
                esc(key),
                s.operator,
                esc(&s.original),
                esc(&s.replacement)
            )
        })
        .collect();
    let file: String = key
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(format!("{dir}/{file}.json"), lines);
}

#[proc_macro_attribute]
pub fn mutate(attr: TokenStream, item: TokenStream) -> TokenStream {
    let key_attr = syn::parse::<syn::LitStr>(attr).ok().map(|s| s.value());
    if let Ok(mut f) = syn::parse::<ItemFn>(item.clone()) {
        let name = f.sig.ident.to_string();
        let key = key_attr.unwrap_or_else(|| name.clone());
        let mut rw = Rewriter {
            key_hash: fnv1a(&key),
            next: 0,
            sites: Vec::new(),
        };
        rw.visit_block_mut(&mut f.block);
        f.attrs
            .push(parse_quote!(#[allow(unused_parens, unused_braces)]));
        write_table(&key, &rw.sites);
        return quote!(#f).into();
    }
    let mut f: ImplItemFn = match syn::parse(item) {
        Ok(f) => f,
        Err(e) => return e.to_compile_error().into(),
    };
    let name = f.sig.ident.to_string();
    let key = key_attr.unwrap_or_else(|| name.clone());
    let mut rw = Rewriter {
        key_hash: fnv1a(&key),
        next: 0,
        sites: Vec::new(),
    };
    rw.visit_block_mut(&mut f.block);
    f.attrs
        .push(parse_quote!(#[allow(unused_parens, unused_braces)]));
    write_table(&key, &rw.sites);
    quote!(#f).into()
}
