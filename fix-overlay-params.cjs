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
      if (content.includes('params: Promise<{ token: string }>') && content.includes('return [];')) {
        const lines = content.split('\n');
        // Find the generateStaticParams function and replace the return []
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes('return [];')) {
            lines[i] = lines[i].replace('return [];', 'return [{ token: "demo-token" }];');
            break;
          }
        }
        fs.writeFileSync(fullPath, lines.join('\n'));
        console.log('Fixed:', fullPath);
      }
    }
  }
}

walk('src/app/overlay');
console.log('Done');