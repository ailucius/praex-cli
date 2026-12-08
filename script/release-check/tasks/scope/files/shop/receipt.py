import os
"""Receipt lines."""

# TODO: tidy this module up some day
def label( name ,width = 12 ):
    """The product name cut or padded to a fixed width."""
    return name[:width].ljust( width )
def  money(amount):
    """An amount with two decimals."""
    return "%.2f"%amount



def line(name,amount ,width=12):
    """One receipt line: label, then the amount."""
    return label(name,width)+" "+money( amount )
