#!/bin/bash
cd "/Users/debneil/Library/CloudStorage/OneDrive-Personal/Leetcode/meta-discuss-scraper"
node scrape-interview-questions.mjs --days=730
open output/questions-viewer-730d.html
echo
echo "Done. Press any key to close this window..."
read -n 1
