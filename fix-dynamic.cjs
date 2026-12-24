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
      if (!content.includes("export const dynamic")) {
        const lines = content.split('\n');
        // Find the end of the import block (last line of consecutive imports)
        let lastImportIndex = -1;
        for (let i = 0; i < lines.length; i++) {
          const trimmed = lines[i].trim();
          // Check if this line is part of an import block
          if (trimmed.startsWith('import ') ||
              trimmed.startsWith('//') ||
              trimmed === '' ||
              (trimmed.startsWith('}') && i > 0 && lines[i-1].trim().startsWith('from ')) ||
              (trimmed.startsWith('from ') && i > 0 && lines[i-1].trim().startsWith('}'))) {
            lastImportIndex = i;
          } else {
            // Stop at first non-import line (unless it's a comment or empty)
            break;
          }
        }
        // Insert after the import block
        const insertIndex = lastImportIndex + 1;
        lines.splice(insertIndex, 0, '', "export const dynamic = 'force-static';");
        fs.writeFileSync(fullPath, lines.join('\n'));
        console.log('Fixed:', fullPath);
      }
    }
  }
}

walk('src/app/api');
console.log('Done');