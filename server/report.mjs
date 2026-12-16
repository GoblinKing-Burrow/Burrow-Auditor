export function reportDelivery(audit, runner, comparison = false) {
  if (audit.reportDeliveryVersion !== 1) return '';
  const report = comparison ? 'complete derived comparison' : 'complete original report, including its first-line verdict';
  if (runner?.harness === 'burrow') {
    return `Report delivery: Put the ${report} in the summary argument of Burrow's finish_subagent completion tool. A file path or a pointer to another tool result is not a delivered report.\n\n`;
  }
  return `Report delivery: Put the ${report} directly in your final assistant response. That response is the report returned to Auditor. Do not replace it with an acknowledgement, a file path, or a pointer to another tool result.${runner?.harness === 'gemini' ? ' Gemini CLI update_topic records internal working state; it is not a completion tool and its summary is not delivered to Auditor. Even if you use update_topic while investigating, your final assistant response must contain the report itself.' : ''}\n\n`;
}
