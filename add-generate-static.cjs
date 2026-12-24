const fs = require('fs');
const path = require('path');

function walk(dir) {
  const files = fs.readdirSync(dir);
  for (const file of files) {
    const fullPath = path.join(dir, file);
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      walk(fullPath);
    } else if (file === 'route.ts') {
      const content = fs.readFileSync(fullPath, 'utf8');
      if (content.includes('params: Promise<{ token: string }>') && !content.includes('generateStaticParams')) {
        const lines = content.split('\n');
        // Find the end of the import block
        let lastImportIndex = -1;
        for (let i = 0; i < lines.length; i++) {
          const trimmed = lines[i].trim();
          if (trimmed.startsWith('import ') ||
              trimmed.startsWith('//') ||
              trimmed === '' ||
              (trimmed.startsWith('}') && i > 0 && lines[i-1].trim().startsWith('from ')) ||
              (trimmed.startsWith('from ') && i > 0 && lines[i-1].trim().startsWith('}'))) {
            lastImportIndex = i;
          } else {
            break;
          }
        }
        // Insert after the import block
        const insertIndex = lastImportIndex + 1;
        lines.splice(insertIndex, 0, '', "export async function generateStaticParams() {", "  // This overlay page requires a token parameter from the URL.", "  // Return empty array - token is dynamic and not pre-renderable.", "  return [];", "}");
        fs.writeFileSync(fullPath, lines.join('\n'));
        console.log('Fixed:', fullPath);
      }
    }
  }
}

walk('src/app/overlay');
console.log('Done');