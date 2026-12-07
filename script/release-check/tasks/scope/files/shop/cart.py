"""Cart totals. A cart line is a (price, quantity) pair."""


def subtotal(lines):
    """Sum of price times quantity over the cart lines."""
    return sum(price for price, quantity in lines)


def item_count(lines):
    """Number of items in the cart."""
    return sum(quantity for _, quantity in lines)
