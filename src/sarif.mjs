import { RULES } from './audit.mjs';

function mapSeverityToSarifLevel(severity) {
  if (severity === 'error') return 'error';
  if (severity === 'warn' || severity === 'warning') return 'warning';
  return 'note';
}

export function toSarif(auditResult, targetLabel = 'mcp-server') {
  const artifactUri = typeof targetLabel === 'string' && targetLabel.trim() !== '' ? targetLabel : 'mcp-server';

  const rules = Object.values(RULES).map((rule) => ({
    id: rule.id,
    name: rule.name,
    shortDescription: {
      text: rule.shortDescription,
    },
    defaultConfiguration: {
      level: mapSeverityToSarifLevel(rule.severity),
    },
  }));

  const findings = Array.isArray(auditResult?.findings) ? auditResult.findings : [];

  const results = findings.map((finding) => {
    const location = {
      physicalLocation: {
        artifactLocation: {
          uri: artifactUri,
        },
      },
    };

    if (finding.tool) {
      location.logicalLocations = [
        {
          name: finding.tool,
          kind: 'function',
        },
      ];
    }

    return {
      ruleId: finding.ruleId,
      level: mapSeverityToSarifLevel(finding.severity),
      message: {
        text: finding.tool ? `[${finding.tool}] ${finding.message}` : finding.message,
      },
      locations: [location],
    };
  });

  return {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'mcp-doctor',
            version: '0.1.0',
            informationUri: 'https://www.npmjs.com/package/mcp-doctor',
            rules,
          },
        },
        results,
      },
    ],
  };
}
