import calc


def test_add():
    assert calc.add(2, 3) == 5


def test_mean_empty():
    # fails today: mean([]) raises ZeroDivisionError
    assert calc.mean([]) == 0


if __name__ == "__main__":
    test_add()
    test_mean_empty()
    print("2 passed")
