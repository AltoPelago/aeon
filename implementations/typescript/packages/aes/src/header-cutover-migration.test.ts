import assert from 'node:assert/strict';
import test from 'node:test';
import {
    admitHeaderCutoverMigrationEvidence, HeaderCutoverError,
    LEGACY_HEADER_MAPPING_REVISION, REVISED_HEADER_MAPPING_REVISION,
    type HeaderCutoverMigrationContext,
} from './index.js';

const sourceMappingRevision = LEGACY_HEADER_MAPPING_REVISION;
const targetMappingRevision = REVISED_HEADER_MAPPING_REVISION;
const claimId = 'sha256:protected-stream';
const mappingBinding = { opaque: true };
const evidence = { claimId, mappingBinding };

function context(overrides: Partial<HeaderCutoverMigrationContext> = {}): HeaderCutoverMigrationContext {
    return {
        sourceMappingRevision, targetMappingRevision,
        verifyContentClaim: id => id === claimId,
        verifyMappingBinding: candidate => candidate === mappingBinding
            ? { mappingRevision: sourceMappingRevision, claimId } : null,
        ...overrides,
    };
}

function rejection(code: string, stage: HeaderCutoverError['stage']) {
    return (error: unknown) => error instanceof HeaderCutoverError
        && error.code === code && error.stage === stage;
}

test('migration gate admits a verified same-claim binding for the pinned source mapping', () => {
    assert.doesNotThrow(() => admitHeaderCutoverMigrationEvidence(evidence, context()));
    assert.doesNotThrow(() => admitHeaderCutoverMigrationEvidence(evidence, context({
        sourceMappingRevision: targetMappingRevision,
        targetMappingRevision: sourceMappingRevision,
        verifyMappingBinding: () => ({ mappingRevision: targetMappingRevision, claimId }),
    })));
});

test('migration gate rejects a matching digest without authenticated mapping evidence', () => {
    let contentChecks = 0;
    assert.throws(() => admitHeaderCutoverMigrationEvidence(evidence, context({
        verifyMappingBinding: () => null,
        verifyContentClaim: () => { contentChecks += 1; return true; },
    })), rejection('AES_INTEGRITY_MAPPING_BINDING_REQUIRED', 'integrity'));
    assert.equal(contentChecks, 0);
    assert.throws(() => admitHeaderCutoverMigrationEvidence(evidence, context({
        verifyMappingBinding: () => ({ mappingRevision: targetMappingRevision, claimId }),
    })), rejection('AES_INTEGRITY_MAPPING_BINDING_REQUIRED', 'integrity'));
    assert.throws(() => admitHeaderCutoverMigrationEvidence(evidence, context({
        verifyMappingBinding: () => ({ mappingRevision: sourceMappingRevision, claimId: 'other-claim' }),
    })), rejection('AES_INTEGRITY_MAPPING_BINDING_REQUIRED', 'integrity'));
    assert.throws(() => admitHeaderCutoverMigrationEvidence(evidence, context({
        verifyContentClaim: () => false,
    })), rejection('AES_INTEGRITY_CLAIM_MISMATCH', 'integrity'));
});

test('migration gate checks external revisions and verifiers before reading evidence', () => {
    let reads = 0;
    const unreadable = Object.defineProperty({}, 'claimId', {
        get() { reads += 1; throw new Error('evidence accessed'); },
    }) as typeof evidence;
    assert.throws(() => admitHeaderCutoverMigrationEvidence(unreadable, context({
        sourceMappingRevision: 'f'.repeat(40),
    })), rejection('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context'));
    assert.throws(() => admitHeaderCutoverMigrationEvidence(unreadable, context({
        targetMappingRevision: 'f'.repeat(40),
    })), rejection('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context'));
    assert.throws(() => admitHeaderCutoverMigrationEvidence(unreadable, context({
        verifyContentClaim: undefined as unknown as HeaderCutoverMigrationContext['verifyContentClaim'],
    })), rejection('AES_COMPAT_CONTEXT_REQUIRED', 'context'));
    assert.equal(reads, 0);
    assert.throws(() => admitHeaderCutoverMigrationEvidence({ claimId: '', mappingBinding }, context()),
        rejection('AES_INTEGRITY_CLAIM_REQUIRED', 'integrity'));
});

test('migration gate fails closed when an external verifier throws', () => {
    const unreadableBinding = Object.defineProperty({ claimId }, 'mappingBinding', {
        get() { throw new Error('binding unavailable'); },
    }) as typeof evidence;
    assert.throws(() => admitHeaderCutoverMigrationEvidence(unreadableBinding, context()),
        rejection('AES_INTEGRITY_VERIFICATION_FAILED', 'integrity'));
    assert.throws(() => admitHeaderCutoverMigrationEvidence(evidence, context({
        verifyMappingBinding: () => { throw new Error('authenticator unavailable'); },
    })), rejection('AES_INTEGRITY_VERIFICATION_FAILED', 'integrity'));
    assert.throws(() => admitHeaderCutoverMigrationEvidence(evidence, context({
        verifyContentClaim: () => { throw new Error('content verifier unavailable'); },
    })), rejection('AES_INTEGRITY_VERIFICATION_FAILED', 'integrity'));
});

test('migration gate uses one claim identity for binding and content verification', () => {
    let reads = 0;
    const changingEvidence = { mappingBinding } as { mappingBinding: typeof mappingBinding; claimId: string };
    Object.defineProperty(changingEvidence, 'claimId', {
        get() { return ++reads === 1 ? 'claim-A' : 'claim-B'; },
    });
    const checked: string[] = [];
    assert.throws(() => admitHeaderCutoverMigrationEvidence(changingEvidence, context({
        verifyMappingBinding: () => ({ mappingRevision: sourceMappingRevision, claimId: 'claim-A' }),
        verifyContentClaim: id => { checked.push(id); return id === 'claim-B'; },
    })), rejection('AES_INTEGRITY_CLAIM_MISMATCH', 'integrity'));
    assert.equal(reads, 1);
    assert.deepEqual(checked, ['claim-A']);

    assert.doesNotThrow(() => admitHeaderCutoverMigrationEvidence(evidence, context()));
});
