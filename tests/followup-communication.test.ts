import { describe, expect, it } from 'vitest';
import { communicationSchema, validateCommunication, followupTemplate, decodeCommunicationEvidence, encodeCommunicationEvidence, isWrittenOnlyCommunication } from '../src/utils/followupCommunication';

describe('followup communication rules', () => {
  it('accepts channel-specific evidence and rejects cross-channel or oversized attachments', () => {
    for (const channel of ['sms', 'whatsapp']) {
      for (const screenshots of [undefined, [], ['/uploads/conversation.png', '/uploads/reply.jpg']]) {
        expect(communicationSchema.safeParse({ channel, warrantyWarningGiven: false, screenshots }).success).toBe(true);
      }
      expect(communicationSchema.safeParse({ channel, warrantyWarningGiven: false, audio: ['/uploads/call.mp3'] }).success).toBe(false);
    }
    for (const screenshots of [['/uploads/invoice.pdf'], ['https://example.test/image.png'], Array(21).fill('/uploads/image.png')]) {
      expect(communicationSchema.safeParse({ channel: 'sms', warrantyWarningGiven: false, screenshots }).success).toBe(false);
    }
    expect(communicationSchema.safeParse({ channel: 'call', warrantyWarningGiven: false, screenshots: ['/uploads/image.png'] }).success).toBe(false);
    expect(communicationSchema.safeParse({ channel: 'call', warrantyWarningGiven: false, audioUnavailable: true, screenshots: ['/uploads/image.png'] }).success).toBe(true);
    expect(communicationSchema.safeParse({ channel: 'sms', warrantyWarningGiven: false, audioUnavailable: true }).success).toBe(false);
    expect(communicationSchema.safeParse({ channel: 'call', warrantyWarningGiven: false, audio: ['/uploads/call.mp4'] }).success).toBe(false);
    expect(communicationSchema.safeParse({ channel: 'call', warrantyWarningGiven: false, audio: Array(11).fill('/uploads/call.mp3') }).success).toBe(false);
    expect(communicationSchema.safeParse({ channel: 'call', warrantyWarningGiven: false, audio: ['/uploads/call.mp3'] }).success).toBe(true);
    const stored = { format: 'followup-contact-v1', reference: '', communication: { channel: 'whatsapp', warrantyWarningGiven: false, screenshots: ['/uploads/conversation.png'] } };
    expect(decodeCommunicationEvidence(JSON.stringify(stored))).toEqual(stored);
  });
  it('validates channel/result pairing and the installation warning without demanding uploads', () => {
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: false }, 'sms_replied', 'not_installed', 'completed')).toMatch(/canal/);
    expect(validateCommunication({ channel: 'sms', warrantyWarningGiven: false }, 'sms_replied', 'not_installed', 'completed')).toMatch(/garantía/);
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: false }, 'answered', 'not_installed', 'completed')).toMatch(/garantía/);
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: false, audioUnavailable: true }, 'answered', 'not_installed', 'completed')).toMatch(/garantía/);
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: true }, 'answered', 'not_installed', 'completed')).toBeNull();
    expect(validateCommunication({ channel: 'sms', warrantyWarningGiven: true }, 'sms_replied', 'not_installed', 'completed')).toBeNull();
    expect(validateCommunication({ channel: 'whatsapp', warrantyWarningGiven: false }, 'sms_replied', 'installed_ok', 'completed')).toBeNull();
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: true, audioUnavailable: true, screenshots: ['/uploads/call.png'] }, 'answered', 'not_installed', 'completed')).toBeNull();
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: true, audio: ['/uploads/call.mp3'] }, 'answered', 'not_installed', 'blocked')).toBeNull();
    expect(validateCommunication({ channel: 'whatsapp', warrantyWarningGiven: false, screenshots: ['/uploads/chat.png'] }, 'sms_replied', 'installed_ok', 'completed')).toBeNull();
    expect(validateCommunication({ channel: 'whatsapp', warrantyWarningGiven: false }, 'sms_replied', null, 'completed')).toMatch(/estado/);
    expect(validateCommunication({ channel: 'whatsapp', warrantyWarningGiven: false }, 'sms_replied', 'installed_ok', 'no_response')).toMatch(/contradice/);
  });
  it('encodes written-only contacts as v2 while keeping legacy uploads in v1', () => {
    const written = { channel: 'call' as const, warrantyWarningGiven: true };
    expect(isWrittenOnlyCommunication(written)).toBe(true);
    expect(isWrittenOnlyCommunication({ channel: 'sms', warrantyWarningGiven: false, screenshots: ['/uploads/chat.png'] })).toBe(false);
    expect(isWrittenOnlyCommunication({ channel: 'call', warrantyWarningGiven: false, audioUnavailable: true })).toBe(false);
    expect(isWrittenOnlyCommunication({ channel: 'call', warrantyWarningGiven: false, audio: ['/uploads/call.mp3'] })).toBe(false);
    const storedV2 = { format: 'followup-contact-v2', reference: 'Cliente confirmó', communication: written };
    expect(encodeCommunicationEvidence('Cliente confirmó', written)).toBe(JSON.stringify(storedV2));
    expect(decodeCommunicationEvidence(JSON.stringify(storedV2))).toEqual(storedV2);
    const legacy = { channel: 'whatsapp' as const, warrantyWarningGiven: false, screenshots: ['/uploads/chat.png'] };
    expect(encodeCommunicationEvidence('', legacy)).toBe(JSON.stringify({ format: 'followup-contact-v1', reference: '', communication: legacy }));
    expect(decodeCommunicationEvidence(JSON.stringify({ format: 'followup-contact-v2', reference: 'x', communication: { channel: 'email', warrantyWarningGiven: false } }))).toBeNull();
  });
  it('never invents piece state or warning without response; wrong numbers require a block', () => {
    for (const result of ['sms_sent', 'sms_no_reply', 'no_answer', 'busy']) {
      const channel = result.startsWith('sms') ? 'sms' : 'call';
      expect(validateCommunication({ channel, warrantyWarningGiven: false }, result, null, 'no_response')).toBeNull();
      expect(validateCommunication({ channel, warrantyWarningGiven: false }, result, 'installed_ok', 'no_response')).toMatch(/estado/);
      expect(validateCommunication({ channel, warrantyWarningGiven: false }, result, null, 'completed')).toMatch(/respuesta/);
    }
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: false }, 'wrong_number', null, 'no_response')).toMatch(/bloqueo/);
    expect(validateCommunication({ channel: 'call', warrantyWarningGiven: false }, 'wrong_number', null, 'blocked')).toBeNull();
  });
  it('provides bilingual templates with actual coverage and safely decodes legacy evidence', () => {
    const terms = { startedAt: '2026-11-01T18:00:00Z', days: 30, policy: 'calendar' as const };
    for (const stage of ['post_3', 'post_7', 'post_14']) for (const language of ['es', 'en'] as const) {
      const text = followupTemplate(stage, language, 'Test customer', 'ORD-TEST', terms);
      expect(text).toContain('30'); expect(text).toContain('ORD-TEST'); expect(text).not.toContain('60');
    }
    expect(communicationSchema.safeParse({ channel: 'email', warrantyWarningGiven: false }).success).toBe(false);
    expect(decodeCommunicationEvidence('Original text')).toBeNull();
    expect(decodeCommunicationEvidence(JSON.stringify({ format: 'followup-contact-v1', reference: 'Client confirmed', communication: { channel: 'sms', warrantyWarningGiven: true } }))).toMatchObject({ reference: 'Client confirmed' });
    expect(decodeCommunicationEvidence('{"format":"followup-contact-v1"}')).toBeNull();
  });
});
