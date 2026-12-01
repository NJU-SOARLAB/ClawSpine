"""Local-only JSON bridge. No network, credentials, or output persistence."""
import json
import sys
from pathlib import Path
from fingerprint import generate_challenges, analyze_global_outputs, load_bank
request = json.load(sys.stdin)
bank = load_bank(Path(__file__).with_name('unified_bank.json'))
if request['action'] == 'challenges':
    result = {'challenges': generate_challenges(request['count']), 'models': [m['id'] for m in bank['models']]}
else:
    try:
        result = analyze_global_outputs(request['outputs'], bank)
    except ValueError:
        result = {'used_outputs': 0, 'results': [], 'diagnostics': [{'error': 'insufficient_fingerprint_output'}]}
print(json.dumps(result))
