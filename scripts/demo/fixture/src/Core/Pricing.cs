namespace Core;

/// <summary>Order pricing rules for the shop.</summary>
public static class Pricing
{
    /// <summary>Orders of this subtotal or more get the bulk discount.</summary>
    public const decimal DiscountThreshold = 100m;

    public const decimal DiscountRate = 0.10m;

    public static decimal Discount(decimal subtotal) =>
        subtotal >= DiscountThreshold ? subtotal * DiscountRate : 0m;

    public static decimal Total(decimal subtotal) => subtotal - Discount(subtotal);
}
