pub fn increment(value: i32) -> i32 {
    value + 1
}

#[cfg(test)]
mod tests {
    #[test]
    fn increments_in_non_default_workspace_member() {
        assert_eq!(super::increment(41), 42);
    }
}
