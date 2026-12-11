import unittest
from proto.codec import BufferLimitError, ProtocolError, encode_frame
from proto.router import ChannelRouter


class TestStreamingProto(unittest.TestCase):
    def test_single_ascii_frame(self):
        r = ChannelRouter()
        raw = encode_frame("chat", "hello world", fin=True)
        self.assertEqual(r.feed(raw), [("chat", "hello world")])

    def test_multibyte_utf8_payload_byte_length(self):
        r = ChannelRouter()
        msg = "Mostar: čćžšđ €100 🚀"
        raw = encode_frame("eu", msg, fin=True)
        self.assertEqual(r.feed(raw), [("eu", msg)])

    def test_utf8_split_across_one_byte_chunks(self):
        r = ChannelRouter()
        msg = "€uro čćž 🚀"
        raw = encode_frame("ch1", msg, fin=True)
        got = []
        for b in raw:
            got.extend(r.feed(bytes([b])))
        self.assertEqual(got, [("ch1", msg)])

    def test_interleaved_fragmented_channels(self):
        r = ChannelRouter()
        wire = (
            encode_frame("a", "hel", fin=False)
            + encode_frame("b", "solo", fin=True)
            + encode_frame("a", "lo!", fin=True)
        )
        self.assertEqual(r.feed(wire), [("b", "solo"), ("a", "hello!")])

    def test_buffer_limit_enforced(self):
        r = ChannelRouter(max_buffer_bytes=32)
        with self.assertRaises(BufferLimitError):
            r.feed(b"FRAME x 100 1\r\n" + b"a" * 40)
