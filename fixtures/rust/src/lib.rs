pub fn twice(n: i32) -> i32 {
    n * 2
}

#[cfg(test)]
mod tests {
    #[test]
    fn doubles_an_integer() {
        assert_eq!(super::twice(9), 18);
    }
}

#[cfg(test)]
#[test]
fn public_origin_is_available_at_compile_time() {
    assert_eq!(env!("EXAMPLE_APP_ORIGIN"), "https://example.test");
}
