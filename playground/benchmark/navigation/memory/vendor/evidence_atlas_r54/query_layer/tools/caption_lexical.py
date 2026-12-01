"""Bounded positive lexical support from causally available source descriptions."""
from collections import Counter
import math
import re

STOP = set('a an the is are was were be been being of to in on at by for from with and or its this that these those it has have there as'.split())


def tokens(text):
    return [word[:-1] if word.endswith('s') and len(word) > 3 else word
            for word in re.findall('[a-z0-9]+', text.lower()) if word not in STOP]


def score_documents(atlas, target, horizon):
    documents = {}
    for node in atlas['objects']:
        description = node.get('visual_description')
        if (description and not description.get('uncertain', True)
                and description['time_seconds'] <= horizon):
            documents[node['id']] = Counter(tokens(description['text']))
    if not documents:
        return {}
    count = len(documents)
    frequency = Counter(term for document in documents.values() for term in document)
    query = set(tokens(target))
    idf = {term: math.log(1 + (count - frequency[term] + .5) /
                              (frequency[term] + .5)) for term in query}
    total_idf = sum(idf.values())
    mean_length = sum(sum(document.values()) for document in documents.values()) / count
    if not total_idf or not mean_length:
        return {}
    # BM25 with k1=1.2, b=.75, divided by its per-query upper bound.
    # Only positive support is added; missing descriptions receive no penalty.
    result = {}
    for entity_id, document in documents.items():
        normalization = 1.2 * (.25 + .75 * sum(document.values()) / mean_length)
        matched = sorted(query & document.keys())
        score = sum(idf[term] * document[term] / (document[term] + normalization)
                    for term in matched) / total_idf
        if score > 0:
            result[entity_id] = {'normalized_bm25': score, 'matched_terms': matched}
    return result
