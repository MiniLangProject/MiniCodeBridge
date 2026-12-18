"""Server-rendered language choice does not alter authentication semantics."""

import pytest

from minicodebridge import create_app, db
from test_server import enroll


@pytest.fixture
def localized_app(tmp_path):
    app = create_app({
        "TESTING": True, "ALLOW_HTTP": True,
        "SECRET_KEY": "temporary-i18n-test-key-over-thirty-two-characters",
        "DATABASE": str(tmp_path / "i18n.sqlite3"),
    })
    with app.app_context():
        db.create_user("Copy", " ")
    enroll(app, "Copy")
    return app


def test_language_priority_accept_header_cookie_and_valid_query(localized_app):
    client = localized_app.test_client()
    response = client.get("/login", headers={"Accept-Language": "de-DE,de;q=0.9,en;q=0.5"})
    assert response.status_code == 200
    assert response.headers["Content-Language"] == "de"
    assert '<html lang="de">' in response.text
    assert "Benutzername" in response.text
    assert 'method="get" action="/login"' in response.text
    assert '<noscript><button' in response.text
    client.set_cookie("mcb_language", "en")
    response = client.get("/login", headers={"Accept-Language": "de"})
    assert response.headers["Content-Language"] == "en"
    response = client.get("/login?lang=de")
    assert response.headers["Content-Language"] == "de"
    assert client.get_cookie("mcb_language").value == "de"
    assert "Accept-Language" in response.vary and "Cookie" in response.vary


def test_unsupported_or_malicious_language_values_do_not_enter_markup(localized_app):
    client = localized_app.test_client()
    client.set_cookie("mcb_language", '" onload="alert(1)')
    response = client.get('/login?lang=%22%3E%3Csvg%20onload%3Dalert(1)%3E', headers={"Accept-Language": "fr"})
    assert response.headers["Content-Language"] == "en"
    assert '<html lang="en">' in response.text
    assert "onload=" not in response.text


def test_german_login_errors_csrf_and_freely_chosen_password(localized_app):
    client = localized_app.test_client()
    client.get("/login?lang=de")
    response = client.post("/login", data={"username": "Copy", "password": " "})
    assert response.status_code == 403
    assert "Dein Anmeldeformular ist abgelaufen." in response.text
    with client.session_transaction() as state:
        csrf = state["login_csrf"]
    response = client.post("/login", data={"username": "Copy", "password": "wrong", "csrf_token": csrf})
    assert response.status_code == 401
    assert "Benutzername oder Passwort ist ungültig." in response.text
    response = client.post("/login", data={"username": "Copy", "password": " ", "csrf_token": csrf})
    assert response.status_code == 302
    response = client.get("/")
    assert response.status_code == 200
    assert '<html lang="de">' in response.text
    assert "Arbeitsbereich" in response.text
    assert "JSON exportieren" in response.text
    assert client.get("/api/me").json["username"] == "Copy"


def test_password_success_and_catalog_are_available_in_selected_language(localized_app):
    client = localized_app.test_client()
    response = client.get("/login?lang=de&password_changed=1")
    assert "Passwort geändert. Melde dich mit deinem neuen Passwort an." in response.text
    response = client.get("/static/locales/de.json")
    assert response.status_code == 200
    assert response.mimetype == "application/json"
    assert response.json["Delete"] == "Löschen"
