const fs = require('fs');
const path = require('path');
const { extractTextFromPDF, formatText, saveOutputToJson } = require('./pdf');

// Get PDF path from command line arguments
const pdfPath = process.argv[2];

if (!pdfPath) {
    console.error('❌ Please provide the path to a PDF file');
    console.log('Usage: node runPdfToJson.js <path-to-pdf>');
    process.exit(1);
}

// Check if file exists
if (!fs.existsSync(pdfPath)) {
    console.error(`❌ Error: File not found - ${pdfPath}`);
    process.exit(1);
}

// Output file name (same as input but with .json extension)
const outputFile = path.basename(pdfPath, path.extname(pdfPath)) + '.json';

async function convertPdfToJson() {
    try {
        console.log(`📄 Processing PDF: ${pdfPath}`);
        
        // Extract text from PDF
        console.log('🔍 Extracting text from PDF...');
        const rawText = await extractTextFromPDF(pdfPath);
        
        // Format the text into JSON
        console.log('🔄 Converting to JSON...');
        const formattedData = await formatText(
            rawText, 
            'Convert this content into a well-structured JSON array of questions and answers. ' +
            'Each question should have a question, options, answer, and explanation field.'
        );
        
        if (formattedData.success) {
            // Save to JSON file
            saveOutputToJson(formattedData.results, outputFile);
            
            console.log(`\n✅ Success! JSON file saved as: ${outputFile}`);
            console.log(`📊 Total questions processed: ${formattedData.results.length}`);
        } else {
            console.error('❌ Error processing PDF:', formattedData.error);
        }
        
    } catch (error) {
        console.error('\n❌ Error processing PDF:', error.message);
        process.exit(1);
    }
}

// Run the conversion
convertPdfToJson();
