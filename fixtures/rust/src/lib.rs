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
