"""Small, explicit English/German presentation catalog shared with the browser."""

import json
from pathlib import Path

from flask import request


GERMAN = json.loads((Path(__file__).parent / "static" / "locales" / "de.json").read_text(encoding="utf-8"))
SUPPORTED = {"en", "de"}


def request_language():
    selected = request.args.get("lang")
    if selected in SUPPORTED:
        return selected
    stored = request.cookies.get("mcb_language")
    if stored in SUPPORTED:
        return stored
    return request.accept_languages.best_match(["en", "de"]) or "en"


def translate(source, **params):
    text = GERMAN.get(source, source) if request_language() == "de" else source
    for name, value in params.items():
        text = text.replace("{" + name + "}", str(value))
    return text


def install(app):
    @app.context_processor
    def translation_context():
        return {"_": translate, "ui_language": request_language()}

    @app.after_request
    def remember_language(response):
        selected = request.args.get("lang")
        if selected in SUPPORTED and request.path in {"/", "/login"}:
            response.set_cookie("mcb_language", selected, max_age=31536000, secure=request.is_secure, samesite="Lax")
        if response.mimetype == "text/html":
            response.headers["Content-Language"] = request_language()
            response.vary.add("Accept-Language")
            response.vary.add("Cookie")
        return response
