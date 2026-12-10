package fixture;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class ChildArithmeticTest {
    @Test
    public void runsTestsInAChildModule() {
        assertEquals(49, 7 * 7);
    }
}
