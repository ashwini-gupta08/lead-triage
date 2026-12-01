import { cfg } from './config.js';

/** Pure, deterministic routing. The LLM never decides status. */
export function route(ex, en, meta = {}) {
  if (meta.llm_failed) {
    return { status: 'NEEDS_REVIEW', reason: `LLM extraction failed (${meta.error || 'unknown'}); kept regex-only data for human review.` };
  }
  if (ex.intent === 'SPAM') return { status: 'REJECTED', reason: 'Intent classified as SPAM.' };
  if (ex.intent === 'UNKNOWN' && ex.confidence_score < 0.4 && !ex.email) {
    return { status: 'REJECTED', reason: `No actionable business request (intent UNKNOWN, confidence ${ex.confidence_score}, no contact info).` };
  }

  const salesLike = ex.intent === 'SALES' || ex.intent === 'PARTNERSHIP';
  const confOk = ex.confidence_score >= cfg.confidenceThreshold;
  const hasContact = !!ex.email;
  const businessEmail = hasContact && en.domain_valid === true && en.is_free_email === false;
  const verified = businessEmail || en.website_live === true;

  if (salesLike && confOk && hasContact && verified) {
    const how = [businessEmail && 'valid business email domain', en.website_live && `live website (HTTP ${en.website_status_code})`].filter(Boolean).join(' + ');
    return { status: 'AUTO_QUALIFIED', reason: `Intent ${ex.intent}, confidence ${ex.confidence_score} >= ${cfg.confidenceThreshold}, contact present, verified via ${how}.` };
  }

  const why = [];
  if (ex.intent === 'SUPPORT') why.push('intent is SUPPORT');
  else if (!salesLike) why.push(`intent is ${ex.intent}`);
  if (!confOk) why.push(`confidence ${ex.confidence_score} < ${cfg.confidenceThreshold}`);
  if (!hasContact) why.push('no contact email');
  else if (en.is_free_email) why.push('free email provider');
  if (hasContact && !verified) why.push('could not verify business email or live website');
  return { status: 'NEEDS_REVIEW', reason: `Needs human review: ${why.join('; ')}.` };
}
