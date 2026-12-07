"""Nonblocking admission for the single, 32-thread relay worker.

Long-lived streams and RPC waits have separate budgets, leaving HTTP capacity
for sign-in and revocation. A lease is idempotent because streaming cleanup can
run both in the generator and when the WSGI server closes an unstarted response.
"""

from __future__ import annotations

import threading
from collections import Counter

from .bridge import BridgeError


class CapacityPool:
    def __init__(self, total: int, per_user: int):
        if type(total) is not int or type(per_user) is not int or total < 1 or per_user < 1:
            raise ValueError("Capacity limits must be positive integers.")
        self.total = total
        self.per_user = per_user
        self.lock = threading.Lock()
        self.active = set()
        self.users = Counter()
        self.keys = Counter()

    def acquire(self, user_id, key=None, key_limit=None):
        token = object()
        with self.lock:
            if len(self.active) >= self.total or self.users[user_id] >= self.per_user:
                raise BridgeError("Live connection capacity reached. Please try again later.", 429)
            if key is not None and key_limit is not None and self.keys[key] >= key_limit:
                raise BridgeError("Too many live connections for this device.", 429)
            self.active.add(token)
            self.users[user_id] += 1
            if key is not None:
                self.keys[key] += 1

        def release():
            with self.lock:
                if token not in self.active:
                    return
                self.active.remove(token)
                self.users[user_id] -= 1
                if not self.users[user_id]:
                    del self.users[user_id]
                if key is not None:
                    self.keys[key] -= 1
                    if not self.keys[key]:
                        del self.keys[key]

        return release
