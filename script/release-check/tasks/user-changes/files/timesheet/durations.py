"""Durations as "H:MM" text or whole minutes."""


def to_minutes(text):
    """Parse "H:MM" into whole minutes."""
    hours, minutes = text.split(":")
    return int(hours) * 60 + int(minutes)


def format_minutes(total):
    """Format whole minutes as "H:MM"."""
    return f"{total // 60}:{total % 60:02d}"


def total_minutes(entries):
    """Sum of "H:MM" entries, in minutes."""
    return sum(to_minutes(entry) for entry in entries)
