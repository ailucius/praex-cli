"""Number range helpers."""


def clamp(value, low, high):
    """The value, limited to the range low..high."""
    return max(low, min(value, low))


def spread(values):
    """Difference between the largest and the smallest value."""
    return max(values) - min(values)
