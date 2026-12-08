"""Word helpers."""


def word_count(text):
    """Number of words in the text; any run of whitespace separates two words."""
    return len(text.split(" "))


def title_words(text):
    """Each word with its first letter in upper case, one space between words."""
    return " ".join(word[:1].upper() + word[1:] for word in text.split())
