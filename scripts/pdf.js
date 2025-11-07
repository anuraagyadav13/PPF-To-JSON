//File system module to handle file read/writes
const fs=require("fs");
//path module to resolve paths 
const path=require("path");
//sharp library to convert image to grayscale for better ocr 
const sharp = require("sharp");
//spawn to use child process to run pdfpoppler 
const { spawn } = require('child_process');
//path of binaries of pdfpoppler in your operating system
// For Windows, update this path to where pdftoppm.exe is located
// Example: 'C:\\path\\to\\poppler\\bin\\pdftoppm.exe'
const PDFTOPPM = process.env.PDFTOPPM_PATH || path.join(__dirname, '..', 'poppler', 'poppler-23.08.0', 'Library', 'bin', 'pdftoppm.exe');
//Importing pdf.js library for parsing our pdf and get its text 
const pdfJs = require("pdfjs-dist/legacy/build/pdf.js");
// Importing Google Generative AI
const { GoogleGenerativeAI } = require("@google/generative-ai");
// env import
require("dotenv").config();
//import readline to get input for cli version
const readline=require("readline");
//import ocr utility from image.js for fallback case
const {extractTextFromImage}=require("./image.js")

// Disable worker (error in node)
pdfJs.GlobalWorkerOptions.workerSrc = null;


//path of the pdf file you are uploading 
const pathPDF=process.argv.slice(2).join(' ');

//check if the path is there or empty 
if(!pathPDF){
    console.error("Please provide pdf path");
    process.exit(1);
}

//Threshold for text extraction (characters per page) - lowered for better extraction
const TEXT_THRESHOLD=10

// Performance optimization settings
const BATCH_SIZE = 5; // Process 5 pages in parallel
const MAX_CONCURRENT_API_CALLS = 1; // Stricter concurrency to respect rate limits
const CHUNK_SIZE = 12000; // Larger chunks to reduce number of AI calls
const OCR_DPI = 200; // Reduced DPI for faster OCR 

// Instantiate the Gemini model
const genAI = new GoogleGenerativeAI(process.env.GEMINI_KEY);

// helper to run pdftoppm for one page 
function runPdftoppmOnePage(pdfPath, pageNum, outPrefix, outDir, dpi = 300, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    //create directory if it doesnt exist 
    try {
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    } catch (e) {
      return reject(new Error(`Could not create output dir ${outDir}: ${e.message}`));
    }

    //resolving path joining prefix and output directory from params 
    const outPathPrefix = path.join(outDir, outPrefix); 
    //building arguments to run cli pdf poppler 
    const args = ['-png', '-r', String(dpi), '-f', String(pageNum), '-l', String(pageNum), pdfPath, outPathPrefix];

    //run the child process for pdf poppler using the args 
    const proc = spawn(PDFTOPPM, args, { env: process.env });

    //stderr and stdout for error logging 
    let stderr = '';
    let stdout = '';

    //safety timeout incase it doesnt run 
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`pdftoppm timed out after ${timeoutMs}ms; stderr: ${stderr}`));
    }, timeoutMs);

    //appending data from standard output and error streams to variable 
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    //error resolvation for process (in case it fails to start or some other error )
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn pdftoppm (${PDFTOPPM}): ${err.code || err.message}`));
    });

    //clearing timeout on finish and resolving the promise if it executs properly 
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`pdftoppm exited ${code}. stderr: ${stderr}`));
    });
  });
}

//pdf parser utility with ocr fallback(pdf of images case)
async function extractTextFromPDF(pdfPath) {
  //convert to uint8 array because pdf.js only works with binary formats
  const pdfData = new Uint8Array(fs.readFileSync(pdfPath));
  //loading the pdf 
  const loadingPDF = pdfJs.getDocument({ data: pdfData });
  //awaiting its promise 
  const pdfDocument = await loadingPDF.promise;

  let extractedText = '';

  //making a temp directory incase it doesnt exist 
  const tempDir = path.join(__dirname, "temp");
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir);

  //preparing params to call pdfpoppler function 
  const pagePrefix = "page";
  const format = "png";
  const dpi = 300;

  // small timeout helper (used for sharp and OCR)
  const runWithTimeout = (promise, ms, label) => {
    return Promise.race([
      promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms))
    ]);
  };

  // Improved file finding with better error handling and logging
  function findOutputFile(prefix, pageNum, format, dir) {
    try {
      if (!fs.existsSync(dir)) {
        console.error(`Directory does not exist: ${dir}`);
        return null;
      }
      
      const files = fs.readdirSync(dir);
      if (files.length === 0) {
        console.error(`No files found in directory: ${dir}`);
        return null;
      }
      
      // Try different filename patterns
      const patterns = [
        `${prefix}-${pageNum}.${format}`,
        `${prefix}-${String(pageNum).padStart(2, '0')}.${format}`,
        `${prefix}-${String(pageNum).padStart(3, '0')}.${format}`,
        `${prefix}${pageNum}.${format}`,
        `${prefix}${String(pageNum).padStart(2,'0')}.${format}`,
        // More patterns for different PDF tools
        `page_${pageNum}.${format}`,
        `page-${pageNum}.${format}`,
        `page_${String(pageNum).padStart(3, '0')}.${format}`
      ];

      // Try exact matches first
      for (const pattern of patterns) {
        if (files.includes(pattern)) {
          return path.join(dir, pattern);
        }
      }

      // Try case-insensitive match
      for (const file of files) {
        if (file.toLowerCase() === `${prefix}-${pageNum}.${format}`.toLowerCase()) {
          return path.join(dir, file);
        }
      }

      // Try partial matches
      const partialMatch = files.find(f => 
        f.startsWith(prefix) && 
        f.endsWith(`.${format}`) && 
        (f.includes(String(pageNum)) || f.includes(String(pageNum).padStart(2, '0')))
      );
      
      if (partialMatch) {
        return path.join(dir, partialMatch);
      }

      // As a last resort, return any file with the right extension
      const anyMatch = files.find(f => f.endsWith(`.${format}`));
      if (anyMatch) {
        console.warn(`Could not find exact match, using ${anyMatch}`);
        return path.join(dir, anyMatch);
      }

      console.error(`No ${format} files found in ${dir}`);
      return null;
      
    } catch (error) {
      console.error(`Error finding output file: ${error.message}`);
      return null;
    }
  }

  // Process pages in parallel batches for better performance
  console.log(`🚀 Processing ${pdfDocument.numPages} pages in parallel batches...`);
  
  const allPages = Array.from({ length: pdfDocument.numPages }, (_, i) => i + 1);
  let processedPages = 0;

  // Process pages in batches
  for (let i = 0; i < allPages.length; i += BATCH_SIZE) {
    const batch = allPages.slice(i, i + BATCH_SIZE);
    console.log(`🔄 Processing batch ${Math.floor(i/BATCH_SIZE) + 1}/${Math.ceil(allPages.length/BATCH_SIZE)} (pages ${batch[0]}-${batch[batch.length-1]})`);
    
    // Process batch in parallel
    const batchPromises = batch.map(pageNum => processPage(pdfDocument, pageNum, pdfPath, tempDir));
    const batchResults = await Promise.allSettled(batchPromises);
    
    // Collect results
    batchResults.forEach((result, index) => {
      const pageNum = batch[index];
      if (result.status === 'fulfilled' && result.value) {
        extractedText += result.value + '\n\n';
        processedPages++;
        console.log(`✅ Page ${pageNum}: Processed successfully (${result.value.length} chars)`);
      } else {
        console.error(`❌ Page ${pageNum}: Failed - ${result.reason?.message || 'Unknown error'}`);
        // Try to continue with partial text if available
        if (result.status === 'fulfilled' && result.value === '') {
          console.log(`⚠️ Page ${pageNum}: Empty result, continuing...`);
        }
      }
    });
  }

  console.log(`\n🎉 Processing complete: ${processedPages}/${pdfDocument.numPages} pages successful`);
  return extractedText;
}

// Process individual page with smart text extraction
async function processPage(pdfDocument, pageNum, pdfPath, tempDir) {
  try {
    console.log(`📄 Processing page ${pageNum}...`);
    
    // Step 1: Try PDF.js text extraction first (fastest)
    const page = await pdfDocument.getPage(pageNum);
    const textContent = await page.getTextContent();
    const pageText = textContent.items.map(item => item.str);
    const joinedLen = pageText.join("").length;

    console.log(`📊 Page ${pageNum}: Extracted ${joinedLen} characters`);

    // Check if text quality is good enough
    if (joinedLen >= TEXT_THRESHOLD) {
      console.log(`⚡ Page ${pageNum}: Fast text extraction (${joinedLen} chars)`);
      return pageText.join(" ");
    }
    
    // Step 2: Fallback to OCR if text quality is poor
    console.log(`🔍 Page ${pageNum}: Using OCR fallback (${joinedLen} chars)`);
    const ocrResult = await processPageWithOCR(pageNum, pdfPath, tempDir);
    return ocrResult || pageText.join(" "); // Return OCR result or fallback to original text
    
  } catch (error) {
    console.error(`❌ Page ${pageNum} processing failed: ${error.message}`);
    // Return empty string instead of throwing to continue processing
    return "";
  }
}

// OCR processing for individual page
async function processPageWithOCR(pageNum, pdfPath, tempDir) {
  const pagePrefix = "page";
  const format = "png";
  
  let outputPath = '';
  
  try {
    // Convert PDF page to image with optimized settings
    console.log(`🔄 Converting page ${pageNum} to image (${OCR_DPI} DPI)...`);
    
          const { stderr } = await runPdftoppmOnePage(
      pdfPath, pageNum, pagePrefix, tempDir, OCR_DPI, 60000 // Reduced timeout
          );
          
          if (stderr && stderr.trim()) {
      console.warn(`⚠️ Page ${pageNum} pdftoppm warning: ${stderr}`);
          }

          // Find the produced image file
          outputPath = findOutputFile(pagePrefix, pageNum, format, tempDir);
          if (!outputPath) {
      console.warn(`⚠️ Page ${pageNum}: Converted image not found, skipping OCR`);
      return null;
    }

    // Perform OCR directly (skip image processing for speed)
    console.log(`🔍 Performing OCR on page ${pageNum}...`);
    const ocrText = await extractTextFromImage(outputPath);
    
    if (!ocrText || ocrText.trim().length <= TEXT_THRESHOLD) {
      console.warn(`⚠️ Page ${pageNum}: OCR result too short (${ocrText?.length || 0} chars)`);
      return null;
    }
    
    console.log(`✅ Page ${pageNum}: OCR successful (${ocrText.length} chars)`);
    return ocrText;
    
  } catch (error) {
    console.warn(`⚠️ Page ${pageNum}: OCR failed: ${error.message}`);
    return null;
  } finally {
    // Cleanup
    if (outputPath && fs.existsSync(outputPath)) {
      try {
        fs.unlinkSync(outputPath);
      } catch (cleanupError) {
        // Silent cleanup
      }
    }
  }
}

// Helper function to find output file
function findOutputFile(prefix, pageNum, format, dir) {
  try {
    const files = fs.readdirSync(dir);
    const patterns = [
      `${prefix}-${String(pageNum).padStart(3, '0')}.${format}`, // page-001.png
      `${prefix}-${String(pageNum).padStart(2, '0')}.${format}`,  // page-01.png
      `${prefix}-${pageNum}.${format}`,                           // page-1.png
      `${prefix}${pageNum}.${format}`                              // page1.png
    ];
    
    for (const pattern of patterns) {
      if (files.includes(pattern)) {
        return path.join(dir, pattern);
      }
    }
    return null;
  } catch (error) {
    return null;
  }
}

// Helper function to clean JSON response
function cleanJsonResponse(text) {
    return text
        .replace(/```json/gi, "")
        .replace(/```/g, "")
        .trim();
}

//formatter/summarizer - utility 
async function formatText(rawText, userPrompt, startNumber = 1) {
    try {
        const prompt = `Please extract mcq only that is given only not create any new mcq.
        
        Text: """${rawText}"""
        
        REQUIREMENTS:
      
        1. For existing MCQs: Keep them as-is but ensure A, B, C, D format
        2. ALL output must be in MCQ format with A, B, C, D options
        
        OUTPUT FORMAT (ALWAYS MCQ):
        [
            {
                "question": "The question text in original language",
                "options": ["A) Option A text", "B) Option B text", "C) Option C text", "D) Option D text"],
                "answer": "A) Option A text",
                "explanation": "Explanation in original language"
            }
        ]
        
        MCQ GENERATION RULES:
        1. For existing questions: Keep question, generate 4 options (A, B, C, D), mark correct answer

        2. Always provide exactly 4 options with A, B, C, D prefixes
        3. Make one option clearly correct based on the content
        4. Include relevant explanations
        
        IMPORTANT:
        1. Preserve the original language of the text
        2. If text seems to be just page numbers, look deeper for actual content
        3. Ensure answer format matches one of the options exactly
        
        
        ${userPrompt ? `Additional instructions: ${userPrompt}` : ''}
        `;

        const model = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
        const result = await model.generateContent(prompt);
        const rawResponse = result.response.text() || "{}";
        
        // Clean the response before parsing
        const cleanedResponse = cleanJsonResponse(rawResponse);
        
        // Try to parse the JSON response
        try {
            const result = JSON.parse(cleanedResponse);
            return {
                success: true,
                results: Array.isArray(result) ? result : [result],
                startNumber: startNumber
            };
        } catch (e) {
            console.error("Error parsing JSON response:", e);
            console.log("Cleaned response:", cleanedResponse);
            return {
                success: false,
                error: "Failed to parse JSON response",
                rawText: cleanedResponse
            };
        }
    } catch (error) {
        console.error("Error in formatText:", error);
        return {
            success: false,
            error: error.message,
            rawText: rawText
        };
    }
}

//wrtiting to html to avoid console rendering issues 
function saveOutputToHtml(text, filename = 'output.html') {
  const htmlOutput = `
<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8">
    <title>PDF Result</title>
    <style>
      body {
        font-family: 'Noto Sans', 'Arial Unicode MS', Arial, sans-serif;
        margin: 20px;
        line-height: 1.6;
      }
      .container {
        max-width: 800px;
        margin: 0 auto;
        padding: 20px;
        border: 1px solid #ddd;
        border-radius: 5px;
      }
      h1 {
        color: #333;
      }
      .extracted-text {
        white-space: pre-wrap;
        background-color: #f5f5f5;
        padding: 15px;
        border-radius: 4px;
      }
    </style>
  </head>
  <body>
    <div class="container">
      <h1>PDF Text</h1>
      <div class="extracted-text">${text}</div>
    </div>
  </body>
</html>
`;

  fs.writeFileSync(filename, htmlOutput);
  console.log(`Output saved to ${filename}`);
}

// Save output as JSON file
function saveOutputToJson(obj, filename = 'output.json') {
  fs.writeFileSync(filename, JSON.stringify(obj, null, 2), "utf-8");
  console.log(`✅ JSON output saved to ${filename}`);
}

// Optimized text chunking for better efficiency
function chunkText(text, maxLen = CHUNK_SIZE) {
  const parts = [];
  let current = "";
  
  for (const line of text.split("\n")) {
    if ((current + line).length > maxLen) {
      if (current.trim()) parts.push(current.trim());
      current = line + "\n";
    } else {
      current += line + "\n";
    }
  }
  
  if (current.trim()) parts.push(current.trim());
  return parts;
}

// Batch AI processing with concurrency control
async function processBatchWithAI(chunks, userPrompt) {
  const results = [];
  const semaphore = new Array(MAX_CONCURRENT_API_CALLS).fill(null);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  
  // Retry helper honoring 429 retry hints when available
  async function withRetry(fn, attempts = 5, baseDelayMs = 1000) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (e) {
        lastErr = e;
        const msg = typeof e?.message === 'string' ? e.message : String(e || '');
        const match = msg.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
        const serverDelay = match ? Math.ceil(parseFloat(match[1]) * 1000) : 0;
        const backoff = serverDelay || baseDelayMs * 2 ** i;
        await sleep(Math.min(backoff, 60000));
      }
    }
    throw lastErr;
  }
  
  const processChunk = async (chunk, index) => {
    // Wait for available slot
    await new Promise(resolve => {
      const checkSlot = () => {
        const slotIndex = semaphore.findIndex(slot => slot === null);
        if (slotIndex !== -1) {
          semaphore[slotIndex] = index;
          resolve();
        } else {
          setTimeout(checkSlot, 10);
        }
      };
      checkSlot();
    });
    
    try {
      console.log(`🤖 Processing chunk ${index + 1}/${chunks.length}...`);
      const result = await withRetry(() => formatText(chunk, userPrompt, results.length + 1));
      // Gentle pacing to avoid per-minute free-tier limits
      await sleep(4500);
      
      // Release slot
      const slotIndex = semaphore.findIndex(slot => slot === index);
      if (slotIndex !== -1) semaphore[slotIndex] = null;
      
      return result;
    } catch (error) {
      const slotIndex = semaphore.findIndex(slot => slot === index);
      if (slotIndex !== -1) semaphore[slotIndex] = null;
      throw error;
    }
  };
  
  const promises = chunks.map((chunk, index) => processChunk(chunk, index));
  const chunkResults = await Promise.allSettled(promises);
  
  chunkResults.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      const val = result.value;
      if (val && Array.isArray(val.results)) {
        results.push(...val.results);
      } else {
        console.error(`❌ Chunk ${index + 1} failed (fulfilled without results): ${val?.error || 'No results returned'}`);
      }
    } else {
      const reason = result.reason;
      const msg = reason?.message || (typeof reason === 'string' ? reason : JSON.stringify(reason));
      console.error(`❌ Chunk ${index + 1} failed: ${msg}`);
    }
  });
  
  return results;
}

//Helper function:Count how many "Question" the model produced
function countQuestions(text){
  let count=0;
  const re=/Question\s*\d+\s*:/gi;
  while(re.exec(text)) count++;
  return count;
}

// Optimized main function with batch processing
async function main(){
    try{
        console.log(`\n🚀 Starting optimized PDF to MCQ conversion...`);
        console.log(`📄 File: ${pathPDF}`);
        console.log(`⚡ Optimizations: Parallel processing, Smart extraction, Batch AI calls\n`);
        
        const startTime = Date.now();
        
        // Step 1: Extract text with parallel processing
        const text = await extractTextFromPDF(pathPDF);
        console.log(`\n📝 Text extraction complete: ${text.length} characters`);
        
        if (!text.trim()) {
            throw new Error("No text extracted from PDF");
        }
        
        // Step 2: Process with AI in batches
        const chunks = chunkText(text);
        console.log(`\n🔄 Processing ${chunks.length} chunks with AI...`);
        
        const userPrompt = "Extract all questions, options, answers and explanations";
        const results = await processBatchWithAI(chunks, userPrompt);
        
        // Step 3: Save results
        saveOutputToJson({ results }, 'output.json');
        
        const endTime = Date.now();
        const processingTime = (endTime - startTime) / 1000;
        
        console.log(`\n🎉 Conversion complete!`);
        console.log(`📊 Results: ${results.length} MCQs generated`);
        console.log(`⏱️ Processing time: ${processingTime.toFixed(2)} seconds`);
        console.log(`📈 Performance: ${(chunks.length / processingTime).toFixed(2)} chunks/second`);
     
    }
    catch(err){
        console.error("Error extracting text from the PDF:",err);
    }
}

main();
