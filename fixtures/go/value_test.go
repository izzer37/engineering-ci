package fixture

import "testing"

func TestTwice(t *testing.T) {
	if got := Twice(12); got != 24 {
		t.Fatalf("Twice(12) = %d; want 24", got)
	}
}
