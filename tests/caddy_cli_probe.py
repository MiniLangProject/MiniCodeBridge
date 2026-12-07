"""Exercise the installer's Caddy stdin commands with a real official binary.

Docker exec itself is mapped to local cwd selection. No Caddy server is started.
Requires a Unix host, OpenSSL and an explicitly supplied Caddy 2 executable.
Only temporary, invented configuration and self-signed fixture credentials exist.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--caddy', required=True, type=Path, help='Absolute path to an executable Caddy 2 binary')
args = parser.parse_args()
BINARY = args.caddy
if not BINARY.is_absolute() or not BINARY.is_file() or not os.access(BINARY, os.X_OK):
    parser.error('--caddy must be an absolute path to an executable file')
ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'installers/server/deploy_existing_caddy.py'
spec = importlib.util.spec_from_file_location('deployment_caddy_cli_probe', SCRIPT)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

with tempfile.TemporaryDirectory(prefix='mcb-caddy-cli-fixture-') as temporary:
    root = Path(temporary)
    config = root / 'etc/caddy'
    runtime = root / 'srv'
    config.mkdir(parents=True)
    runtime.mkdir()
    (config / 'sites').mkdir()
    (config / 'fragments').mkdir()
    (config / 'fragments/headers.caddy').write_text('header X-Fixture "retained"\n')
    (config / 'sites/existing.caddy').write_text('''http://existing.example.test:8088 {
    import ../fragments/headers.caddy
    respond "existing site"
}
https://certificate.example.test:8443 {
    tls fixture-cert.pem fixture-key.pem
    respond "existing certificate"
}
''')
    original = b'''{
    admin off
    auto_https off
}
import sites/*.caddy
'''
    addition = b'''\nhttp://bridge.example.test:8090 {
    reverse_proxy 127.0.0.1:8000 {
        flush_interval -1
    }
}
'''
    source = config / 'Caddyfile'
    source.write_bytes(original)
    subprocess.run([
        'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=certificate.example.test', '-keyout', str(runtime / 'fixture-key.pem'),
        '-out', str(runtime / 'fixture-cert.pem'),
    ], check=True, capture_output=True)
    env = dict(os.environ, XDG_DATA_HOME=str(root / 'data'), XDG_CONFIG_HOME=str(root / 'config'))
    invocations = []

    def cli(arguments, *, cwd, data=None, success=True):
        result = subprocess.run([str(BINARY), *arguments], cwd=cwd, env=env, input=data,
                                capture_output=True, timeout=15)
        invocations.append({'arguments': arguments, 'cwd': cwd.relative_to(root).as_posix(),
                            'exit_code': result.returncode})
        if success and result.returncode:
            raise RuntimeError(result.stderr.decode())
        return result

    baseline = json.loads(cli(['adapt', '--config', str(source), '--adapter', 'caddyfile'], cwd=runtime).stdout)
    native_candidates = []

    def local_exec(arguments, *, data=None, raw=False, **kwargs):
        assert arguments[:3] == ['docker', 'exec', '-i']
        assert arguments[arguments.index('caddy') - 1] == 'fixture'
        cwd = config if '--workdir' in arguments else runtime
        if '--workdir' in arguments:
            assert arguments[arguments.index('--workdir') + 1] == '/etc/caddy'
        result = cli(arguments[arguments.index('caddy') + 1:], cwd=cwd, data=data)
        if 'adapt' in arguments and data == original + addition:
            native_candidates.append(result.stdout)
        return result.stdout if raw else result.stdout.decode().strip()

    deploy.run = local_exec
    deploy.validate_candidate('fixture', original + addition, original=original, adapted=baseline)
    assert source.read_bytes() == original
    assert len(native_candidates) == 1
    # The precise stdin-adapt result equals adaptation at the original file path.
    source.write_bytes(original + addition)
    from_file = json.loads(cli(['adapt', '--config', str(source), '--adapter', 'caddyfile'], cwd=runtime).stdout)
    assert from_file == json.loads(native_candidates[0])
    cli(['validate', '--config', str(source), '--adapter', 'caddyfile'], cwd=runtime)
    source.write_bytes(original)
    # Relative certificate paths must be provisioned from the original runtime cwd.
    wrong_cwd = cli(['validate', '--config', '-'], cwd=config, data=native_candidates[0], success=False)
    assert wrong_cwd.returncode != 0
    assert b'fixture-cert.pem' in wrong_cwd.stderr
    # Invalid new directives are rejected by the actual CLI before source changes.
    try:
        deploy.validate_candidate('fixture', original + b'\nhttp://bad.example.test {\n unknown_directive\n}\n',
                                  original=original, adapted=baseline)
    except RuntimeError as error:
        assert 'unknown_directive' in str(error)
    else:
        raise AssertionError('Malformed candidate was accepted')
    assert source.read_bytes() == original
    # A different adaptation of the original fails closed before applying a route.
    try:
        deploy.validate_candidate('fixture', original + addition, original=original, adapted={'different': True})
    except RuntimeError as error:
        assert 'working directory' in str(error)
    else:
        raise AssertionError('Mismatched adaptation context was accepted')
    assert source.read_bytes() == original
    print(json.dumps({
        'version': subprocess.check_output([str(BINARY), 'version'], text=True).strip(),
        'result': 'passed',
        'relative_imports': 'root glob plus nested relative file import retained',
        'stdin_json_matches_file_adaptation': True,
        'native_json_validation_from_original_runtime_cwd': 'passed',
        'different_certificate_cwd_rejected': True,
        'malformed_candidate_rejected': True,
        'mismatched_original_adaptation_rejected': True,
        'original_file_preserved': True,
        'server_started': False,
        'cli_invocations': invocations,
    }, indent=2))
