using Core;
using Xunit;

namespace T0;

public class PricingTests
{
    [Fact]
    public void Small_orders_pay_full_price() => Assert.Equal(80m, Pricing.Total(80m));

    [Fact]
    public void Discount_applies_at_the_threshold() => Assert.Equal(90m, Pricing.Total(100m));

    [Fact]
    public void Large_orders_get_ten_percent_off() => Assert.Equal(225m, Pricing.Total(250m));
}
