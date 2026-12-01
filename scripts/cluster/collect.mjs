#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { collectBatch } from './contract.mjs';

const [batchFile, resultDirectory, outputFile] = process.argv.slice(2);
if (!batchFile || !resultDirectory || !outputFile || process.argv.length !== 5) throw new Error('Usage: collect.mjs BATCH.json RESULT_DIRECTORY NEW_SUMMARY.json');
const result = collectBatch(JSON.parse(readFileSync(batchFile, 'utf8')), resultDirectory);
writeFileSync(outputFile, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ outputFile, planned: result.planned, completed: result.completed,
  incompleteAttempts: result.incompleteAttempts, infrastructurePassed: result.infrastructurePassed, taskSuccesses: result.taskSuccesses }));
