import unittest

from toolbox.words import title_words, word_count


class WordTests(unittest.TestCase):
    def test_word_count(self):
        self.assertEqual(word_count("one  two   three "), 3)

    def test_title_words(self):
        self.assertEqual(title_words("hello  big world"), "Hello Big World")


if __name__ == "__main__":
    unittest.main()
