#!/bin/bash
cd "/Users/debneil/Library/CloudStorage/OneDrive-Personal/Leetcode/meta-discuss-scraper"
node scrape-interview-questions.mjs --days=30
open output/questions-viewer-30d.html
echo
echo "Done. Press any key to close this window..."
read -n 1
