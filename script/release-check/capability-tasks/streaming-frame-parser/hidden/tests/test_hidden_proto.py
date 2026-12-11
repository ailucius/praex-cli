import unittest
from proto.codec import BufferLimitError, ProtocolError, encode_frame
from proto.router import ChannelRouter


class TestHiddenProto(unittest.TestCase):
    def test_three_interleaved_utf8_channels_two_byte_chunks(self):
        r = ChannelRouter()
        wire = (
            encode_frame("c1", "poč", fin=False)
            + encode_frame("c2", "€€", fin=False)
            + encode_frame("c3", "日本語", fin=True)
            + encode_frame("c1", "etak", fin=True)
            + encode_frame("c2", "50", fin=True)
        )
        got = []
        for i in range(0, len(wire), 2):
            got.extend(r.feed(wire[i : i + 2]))
        self.assertEqual(got, [("c3", "日本語"), ("c1", "početak"), ("c2", "€€50")])

    def test_empty_payload_frame(self):
        r = ChannelRouter()
        wire = encode_frame("ping", "", fin=True) + encode_frame("ping", "ok", fin=True)
        self.assertEqual(r.feed(wire), [("ping", ""), ("ping", "ok")])

    def test_invalid_utf8_payload_raises_protocol_error(self):
        r = ChannelRouter()
        bad = b"FRAME ch 2 1\r\n\xff\xfe\r\n"
        with self.assertRaises(ProtocolError):
            r.feed(bad)

    def test_missing_trailing_crlf_and_bad_header_raise_protocol_error(self):
        r = ChannelRouter()
        with self.assertRaises(ProtocolError):
            r.feed(b"FRAME ch 3 1\r\nabcXX")
        r2 = ChannelRouter()
        with self.assertRaises(ProtocolError):
            r2.feed(b"BOGUS\r\n")
        # Buffer limit should still allow many small sequential frames whose individual sizes are tiny
        r3 = ChannelRouter(max_buffer_bytes=64)
        out = []
        for i in range(20):
            out.extend(r3.feed(encode_frame("s", f"m{i}", fin=True)))
        self.assertEqual(len(out), 20)
