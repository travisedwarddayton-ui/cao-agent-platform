"""Winin deposit reconciliation worker for the CAO agent platform.

Runs on a dedicated VM inside Winin's network. Reads customer deposit emails
from the accounting inbox, verifies each against IWCS via a Citrix session,
posts proposals to the CAO Sportsbook Finance ledger, and — after Carlos
approves — executes the IWCS deposit and records the result.
"""
__version__ = "0.1.0"
