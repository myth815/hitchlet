$ErrorActionPreference='Stop'
$source=Join-Path $PSScriptRoot '../../src/drivers/hyperv-local.ps1'
$tokens=$null
$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if($errors.Count -ne 0){throw $errors[0]}
$normalizer=$ast.Find({
 param($node)
 $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Normalize-Rgb565Thumbnail'
},$false)
if(!$normalizer){throw 'Missing native thumbnail normalizer'}
. ([ScriptBlock]::Create($normalizer.Extent.Text))

$width=16
$height=17
[byte[]]$pixels=New-Object byte[] (2*$width*$height)
for($i=0;$i -lt $pixels.Length;$i++){$pixels[$i]=$i%251}
[byte[]]$prefixed=@(0,0,2,36)+$pixels
$expected=[Convert]::ToBase64String($pixels)
foreach($image in @($pixels,$prefixed)){
 $actual=Normalize-Rgb565Thumbnail $image $width $height
 if($actual -isnot [byte[]] -or [Convert]::ToBase64String($actual) -ne $expected){
  throw 'Native thumbnail bytes changed'
 }
}

$prefixed[3]--
foreach($invalid in @($prefixed,$pixels[0..31],@())){
 try{
  $null=Normalize-Rgb565Thumbnail $invalid $width $height
  throw 'Invalid thumbnail accepted'
 }catch{
  if($_.Exception.Message -ne 'console_frame_length'){throw}
 }
}
