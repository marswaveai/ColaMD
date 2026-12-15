#!/bin/bash
# Xcode verifies the prebuilt resources with macOS system tools.
set -euo pipefail
/usr/bin/perl - "$@" <<'PERL'
use strict;
use warnings;
use Digest::SHA qw(sha256_hex);
use File::Find qw(find);
use JSON::PP;

my ($root, $mode) = @ARGV;
$mode //= '--verify';
chdir $root or die "Cannot read repository: $!\n";
my $output = 'mobile/ios/ColaMDReader/EditorWeb';
my $input_list = 'mobile/ios/EditorWebSources.xcfilelist';
my $json = JSON::PP->new->canonical->utf8;

sub fail_build {
    die "error: $_[0]. Run npm ci and npm run build:ios at the repository root.\n";
}

sub read_file {
    my ($path) = @_;
    open my $handle, '<:raw', $path or fail_build("Cannot read $path: $!");
    local $/;
    return <$handle> // '';
}

sub inventory {
    my ($base, @roots) = @_;
    my %files;
    local $SIG{__WARN__} = sub { fail_build($_[0]) };
    for my $path (@roots) {
        -e $path or fail_build("Missing $path");
        find({ no_chdir => 1, wanted => sub {
            my $file = $File::Find::name;
            -l $file and fail_build("Unexpected symlink $file");
            return if -d $file;
            -f $file or fail_build("Unexpected file type $file");
            my $relative = substr($file, length($base));
            return if $base ne '' && $relative eq 'manifest.json';
            $files{$relative} = sha256_hex(read_file($file));
        }}, $path);
    }
    return \%files;
}

if ($mode eq '--files') {
    print $json->encode(inventory("$output/", $output));
    exit 0;
}
my @inputs = split /\n/, read_file($input_list);
for (@inputs) {
    s{^\$\(SRCROOT\)/\.\./\.\./}{} or fail_build("Invalid source path: $_");
}
my $source_files = inventory('', @inputs);
my $source_sha = sha256_hex($json->encode($source_files));
if ($mode eq '--source-files') {
    print $json->encode($source_files);
    exit 0;
}
if ($mode eq '--inputs') {
    print "$source_sha\n";
    exit 0;
}

-f "$output/manifest.json" or fail_build('EditorWeb manifest is missing');
my $manifest_data = read_file("$output/manifest.json");
my $manifest = eval { $json->decode($manifest_data) };
ref $manifest eq 'HASH' && ($manifest->{version} // 0) == 1 or fail_build('Invalid EditorWeb manifest');
($manifest->{sourceSHA256} // '') eq $source_sha
    && $json->encode($manifest->{sourceFiles}) eq $json->encode($source_files)
    or fail_build('EditorWeb was built from different source files');
my $files = inventory("$output/", $output);
exists $files->{'index.html'} && exists $files->{'ThirdParty/README.md'} or fail_build('EditorWeb is incomplete');
$json->encode($manifest->{files}) eq $json->encode($files) or fail_build('EditorWeb files are missing, extra or damaged');
if (my $stamp = $ENV{SCRIPT_OUTPUT_FILE_0}) {
    open my $handle, '>', $stamp or die "error: Cannot write validation stamp: $!\n";
    print {$handle} "$source_sha\n";
    close $handle or die "error: Cannot finish validation stamp: $!\n";
}
print "EditorWeb verified (", scalar(keys %$files), " files)\n";
PERL
