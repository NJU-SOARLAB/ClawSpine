"""Trusted, explicit goal projection; never expose the input record to an actor.

GOAT uses the original task order and original image camera. Its upstream loader
filters descriptions longer than 55 words; this experiment retains those tasks.
That variation and raw-language/image versus cached embeddings require freeze.
"""
from __future__ import annotations
import copy
import math
from pathlib import Path
from manifest import digest

ANSWER_TEXT_POLICY = 'source_answer_text_vocab_index_v1'


def answer_vocabulary(value):
    words = value.get('word_list') if isinstance(value, dict) else value
    if (not isinstance(words, list) or not words or
            any(not isinstance(w, str) or not w for w in words)):
        raise ValueError('INVALID_ANSWER_VOCABULARY')
    # Habitat VocabDict preserves duplicate words, with the final occurrence in
    # word2idx. It prepends <unk> only when absent. Retain that exact behavior.
    if '<unk>' not in words:
        return ['<unk>'] + list(words)
    return list(words)


def resolve_answer_id(question, words, policy='official_scalar'):
    words = answer_vocabulary(words)
    token = question.get('answer_token')
    if policy == 'official_scalar':
        if type(token) is not int or not 0 <= token < len(words):
            raise ValueError('EQA_SOURCE_ANSWER_TOKEN_NOT_SCALAR')
        return token
    if policy != ANSWER_TEXT_POLICY:
        raise ValueError('UNKNOWN_ANSWER_TOKEN_POLICY')
    # Explicit migration only: exact source text, no case folding or synonyms.
    try:
        return {word: index for index, word in enumerate(words)}[question['answer_text']]
    except (ValueError, KeyError):
        raise ValueError('EQA_SOURCE_ANSWER_NOT_IN_VOCABULARY') from None


def validate_answer_action(answer_id, words):
    if type(answer_id) is not int or not 0 <= answer_id < len(words):
        raise ValueError('ANSWER_ID_OUTSIDE_FROZEN_VOCABULARY')
    return answer_id


def goat_goals(episode, catalog):
    """Resolve all original subtasks, including available child categories.

    catalog must contain the entire per-scene source goals dictionary, not the
    earlier draft's selected-category subset. Missing declared child catalogs
    cannot be distinguished from an incomplete capture without a completeness
    receipt; preparation is responsible for binding the complete source.
    """
    out = []
    for task in episode['tasks']:
        if not isinstance(task, list) or len(task) < 3 or task[1] not in {'object', 'image', 'description'}:
            raise ValueError('INVALID_GOAT_TASK')
        key = Path(episode['scene_id']).name + '_' + task[0]
        own = catalog.get(key)
        if not own:
            raise ValueError('GOAT_CATEGORY_GOALS_MISSING')
        goals = list(own)
        for category in own[0].get('children_object_categories') or []:
            goals.extend(catalog.get(Path(episode['scene_id']).name + '_' + category, []))
        if task[1] != 'object':
            goals = [g for g in goals if g['object_id'] == task[2]]
            if len(goals) != 1:
                raise ValueError('GOAT_INSTANCE_RESOLUTION_AMBIGUOUS')
        if not goals or any(not g.get('view_points') for g in goals):
            raise ValueError('GOAT_VIEW_POINTS_REQUIRED')
        out.append(copy.deepcopy(goals))
    if not out:
        raise ValueError('EMPTY_GOAT_SEQUENCE')
    return out


def image_parameters(episode, goals, index):
    task = episode['tasks'][index]
    if task[1] != 'image' or len(task) != 4 or type(task[3]) is not int or task[3] < 0:
        raise ValueError('INVALID_GOAT_IMAGE_TASK')
    try:
        source = goals[index][0]['image_goals'][task[3]]
    except (IndexError, KeyError):
        raise ValueError('GOAT_ORIGINAL_IMAGE_MISSING') from None
    params = {k: copy.deepcopy(source[k]) for k in ('position', 'rotation', 'hfov', 'image_dimensions')}
    if (len(params['position']) != 3 or len(params['rotation']) != 4 or
            any(not math.isfinite(v) for v in params['position'] + params['rotation']) or
            not math.isfinite(params['hfov']) or not 0 < params['hfov'] < 180 or
            len(params['image_dimensions']) != 2 or
            any(type(v) is not int or not 0 < v <= 8192 for v in params['image_dimensions'])):
        raise ValueError('INVALID_GOAT_IMAGE_PARAMETERS')
    return params


class GoalProjector:
    """Public projection. Only current goal; private pose stays inside renderer."""
    def __init__(self, unit, *, goals=None, vocabulary=None, render_image=None):
        self.unit = unit
        self.ep = unit['episode']
        self.goals = goals
        self.vocabulary = answer_vocabulary(vocabulary) if vocabulary is not None else None
        self.render_image = render_image
        self.images = {}

    def current(self, index=0):
        suite, ep = self.unit['suite'], self.ep
        if type(index) is not int or index < 0 or (suite != 'goat_bench' and index != 0):
            raise ValueError('INVALID_SUBGOAL')
        if suite in {'hm3d_objectnav', 'hm3d_ovon'}:
            return {'kind': 'object', 'category': ep['object_category']}
        if suite == 'mp3d_eqa':
            if self.vocabulary is None:
                raise ValueError('ANSWER_VOCABULARY_REQUIRED')
            # Dict insertion order follows first occurrence; values follow the
            # last occurrence, exactly Habitat VocabDict.word2idx. Compact only
            # the display, never rewrite the original vocabulary or IDs.
            mapping = {word: index for index, word in enumerate(self.vocabulary)}
            return {'kind': 'question', 'text': ep['question']['question_text'],
                    'answer_options': [{'answer_id': index, 'text': word} for word, index in mapping.items()],
                    'answer_vocabulary_size': len(self.vocabulary),
                    'answer_vocabulary_sha256': digest(self.vocabulary), 'answer_action': 'ANSWER',
                    'answer_id_semantics': 'Habitat_VocabDict_word2idx_last_occurrence_in_full_vocabulary'}
        if suite != 'goat_bench':
            raise ValueError('UNSUPPORTED_GOAL_PROJECTION')
        if index >= len(ep['tasks']):
            if index != len(ep['tasks']):
                raise ValueError('INVALID_SUBGOAL')
            return {'kind': 'complete', 'subgoal_index': index, 'subgoal_count': len(ep['tasks'])}
        task = ep['tasks'][index]
        out = {'kind': task[1], 'subgoal_index': index, 'subgoal_count': len(ep['tasks'])}
        if task[1] == 'object':
            out['category'] = task[0]
        elif task[1] == 'description':
            out['text'] = self.goals[index][0]['lang_desc']
        elif task[1] == 'image':
            if self.render_image is None:
                raise ValueError('GOAT_IMAGE_RENDERER_REQUIRED')
            if index not in self.images:
                rendered = self.render_image(image_parameters(ep, self.goals, index))
                # Explicit image transport projection, never arbitrary renderer metadata.
                required = ('media_type', 'data_base64', 'width', 'height', 'encoding')
                self.images[index] = {k: rendered[k] for k in required}
            out['image'] = copy.deepcopy(self.images[index])
        else:
            raise ValueError('INVALID_GOAT_MODALITY')
        return out
