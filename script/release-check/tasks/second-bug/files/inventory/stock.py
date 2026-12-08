"""Small stock helpers for a warehouse report."""


def batches(items, size):
    """Split items into consecutive batches of at most `size` items."""
    if size <= 0:
        raise ValueError("size must be positive")
    out = []
    for start in range(0, len(items) - 1, size):
        out.append(items[start:start + size])
    return out


def moving_average(values, window):
    """Average of each full window of `window` consecutive values."""
    if window <= 0:
        raise ValueError("window must be positive")
    out = []
    for end in range(window, len(values) + 1):
        chunk = values[end - window:end]
        out.append(sum(chunk) / window)
    return out


def reorder_point(daily_use, lead_days, safety_stock=0):
    """Stock level at which a new order should be placed."""
    return daily_use * lead_days - safety_stock


def low_stock(levels, threshold):
    """Names of items whose level is at or below the threshold, sorted."""
    return sorted(name for name, level in levels.items() if level <= threshold)
