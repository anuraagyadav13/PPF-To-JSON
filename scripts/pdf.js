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
const PDFTOPPM = process.env.PDFTOPPM_PATH || 'pdftoppm';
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
const pathPDF=process.argv[2];

//check if the path is there or empty 
if(!pathPDF){
    console.error("Please provide pdf path");
    process.exit(1);
}

//Threshold for text extraction (characters per page)
const TEXT_THRESHOLD=50 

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

  //iterating for each page
  for (let pageNum = 1; pageNum <= pdfDocument.numPages; pageNum++) {
    const page = await pdfDocument.getPage(pageNum);
    const textContent = await page.getTextContent();
    const pageText = textContent.items.map(item => item.str);
    const joinedLen = pageText.join("").length;

      // Check if page is an image or has insufficient text
      if (joinedLen < TEXT_THRESHOLD) {
        console.log(`\n📄 Page ${pageNum} appears to be an image or has insufficient text (${joinedLen} chars < ${TEXT_THRESHOLD} threshold).. using OCR`);
        
        let outputPath = null;
        let grayPath = null;
        let ocrText = '';
        
        try {
          // Step 1: Convert PDF page to image with higher DPI for better OCR
          const useDpi = 400; // Increased DPI for better Hindi character recognition
          console.log(`🔄 Converting page ${pageNum} to image (${useDpi} DPI)...`);
          
          // Run pdftoppm with increased timeout and error handling
          const { stderr } = await runPdftoppmOnePage(
            pdfPath, 
            pageNum, 
            pagePrefix, 
            tempDir, 
            useDpi, 
            180000 // 3 minute timeout
          );
          
          if (stderr && stderr.trim()) {
            console.warn(`⚠️ pdftoppm stderr: ${stderr}`);
          }

          // Find the produced image file
          outputPath = findOutputFile(pagePrefix, pageNum, format, tempDir);
          if (!outputPath) {
            throw new Error(`❌ Converted image not found in ${tempDir}`);
          }
          console.log(`✅ Image generated: ${outputPath}`);

          // Create grayscale version for better OCR
          grayPath = outputPath.replace(/\.(png|jpe?g)$/i, "_gray.$1");
          console.log(`🖼️  Converting to grayscale for better OCR...`);
          
          // Use sharp to enhance the image before OCR
          try {
            await runWithTimeout(
              sharp(outputPath)
                .grayscale()
                .normalize()
                .modulate({ brightness: 1.1, contrast: 1.1 })
                .sharpen()
                .toFile(grayPath),
              30000, // 30s timeout
              `sharp grayscale page ${pageNum}`
            );
            console.log(`✅ Grayscale image saved: ${grayPath}`);
          } catch (sharpError) {
            console.warn(`⚠️ Image processing warning: ${sharpError.message}. Continuing with original image.`);
            grayPath = outputPath; // Fallback to original image
          }

          // Perform OCR with timeout and retry logic
          const maxRetries = 2;
          let retryCount = 0;
          let lastError = null;
          
          while (retryCount <= maxRetries) {
            try {
              console.log(`🔍 Running OCR (attempt ${retryCount + 1}/${maxRetries + 1})...`);
              ocrText = await runWithTimeout(
                extractTextFromImage(grayPath),
                120000, // 2 minute timeout per attempt
                `OCR page ${pageNum}`
              );
              
              if (ocrText && ocrText.trim().length > 10) { // Ensure we got meaningful text
                console.log(`✅ OCR successful! Extracted ${ocrText.length} characters`);
                break;
              } else {
                throw new Error('OCR returned empty or insufficient text');
              }
              
            } catch (ocrError) {
              lastError = ocrError;
              retryCount++;
              if (retryCount <= maxRetries) {
                console.warn(`⚠️ OCR attempt ${retryCount} failed: ${ocrError.message}. Retrying...`);
                await new Promise(resolve => setTimeout(resolve, 2000)); // Wait 2s before retry
              }
            }
          }
          
          if (!ocrText || ocrText.trim().length <= 10) {
            throw lastError || new Error('OCR failed after all retries');
          }
          
          // Append OCR result with page marker
          extractedText += `--- Page ${pageNum} (OCR) ---\n${ocrText}\n\n`;

      } catch (err) {
        const errorMsg = `OCR failed for page ${pageNum}: ${err && err.message ? err.message : err}`;
        console.error('\x1b[31m%s\x1b[0m', errorMsg); // Red color for error
        if (err.message && err.message.includes('pdftoppm')) {
          console.error('\x1b[33m%s\x1b[0m', 'Please make sure Poppler is installed and added to your system PATH.');
          console.error('\x1b[33m%s\x1b[0m', 'Download Poppler for Windows: https://github.com/oschwartz10612/poppler-windows/releases/');
          console.error('\x1b[33m%s\x1b[0m', 'After installation, add the bin folder to your system PATH or set the PDFTOPPM_PATH environment variable.');
        }
        extractedText += `--- Page ${pageNum} (OCR Failed) ---\n${pageText.join(" ")}\n\n`;
      } finally {
        try { if (outputPath && fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch (e) {}
        try { if (grayPath && fs.existsSync(grayPath)) fs.unlinkSync(grayPath); } catch (e) {}
      }
    } else {
      extractedText += `--- Page ${pageNum} ---\n${pageText.join(" ")}\n\n`;
    }
  }

  return extractedText;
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
        const prompt = `Please carefully analyze the following text and extract all educational content, questions, and answers. 
        If the text appears to be just page numbers or navigation, look deeper for actual content.
        
        Text: """${rawText}"""
        
        Format the output as a JSON array of objects with the following structure:
        [
            {
                "\u092A\u094D\u0930\u0936\u094D\u0928": "The question text in Hindi",
                "\u0935\u093F\u0915\u0932\u094D‍प": ["Option 1 in Hindi", "Option 2 in Hindi", ...],
                "\u0909\u0924\u094D\u0924\u0930": "The correct answer in Hindi",
                "\u0935\u094D‍य\u093E\u0916\u094D‍य\u093E": "Explanation in Hindi"
            },
            ...
        ]
        
        Important notes:
        1. If the text seems to be just page numbers, look for actual content in the text
        2. If you find any educational content, questions, or answers, include them
        3. If the text is in English, translate it to Hindi
        4. If no questions are found, try to extract key concepts or important points
        5. If the text is from an educational book, focus on extracting learning content
        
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

//Helper function:split text into safe chunks for gemini
function chunkText(text, maxLen=4000){
  const parts=[];
  let current="";
  for(const line of text.split("\n")){
    if((current+line).length>maxLen){
      parts.push(current);
      current=line+"\n";
    } else {
      current+=line+"\n";
    }
  }
  if(current.trim()) parts.push(current);
  return parts;
}

//Helper function:Count how many "Question" the model produced
function countQuestions(text){
  let count=0;
  const re=/Question\s*\d+\s*:/gi;
  while(re.exec(text)) count++;
  return count;
}

//main function
async function main(){
    try{
        //extracting the text from pdf
        const text=await extractTextFromPDF(pathPDF);
        console.log("Extracted Text:\n",text);

        //getting input 
        const rl=readline.createInterface({
            input:process.stdin,
            output:process.stdout,
        });

        //taking input of user query 
        rl.question("Enter your query:\n", async(userPrompt) => {
            const chunks = chunkText(text);
            let finalResults = [];
            let nextNumber = 1;

            for (let i = 0; i < chunks.length; i++) {
                console.log(`\n--- Processing Chunk ${i + 1}/${chunks.length} ---`);
                const out = await formatText(chunks[i], userPrompt, nextNumber);
                console.log(`Chunk ${i + 1} Output:\n`, out);

                if (out && out.results) {
                    finalResults = finalResults.concat(out.results);
                    nextNumber += out.results.length;
                }
            }

            saveOutputToJson({ results: finalResults }, 'output.json');
            console.log("\nFinal JSON:\n", JSON.stringify(finalResults, null, 2));
            rl.close();
        })

     
    }
    catch(err){
        console.error("Error extracting text from the PDF:",err);
    }
}

main();
