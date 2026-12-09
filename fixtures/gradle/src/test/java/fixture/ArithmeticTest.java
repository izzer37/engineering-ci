package fixture;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class ArithmeticTest {
    @Test
    public void doublesAnInteger() {
        assertEquals(42, 21 * 2);
    }
}
